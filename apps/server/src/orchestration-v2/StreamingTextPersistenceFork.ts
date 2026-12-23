// Fork-only batched delta persistence for streaming assistant text (SHOP-1605).
// Live clients still receive every chunk immediately; SQLite persists only appended text deltas
// every 200 ms into an index-free table, then writes the full row once on completion.

import {
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { extendsPrefix } from "./assistantStreaming.ts";

export const DEFAULT_STREAMING_TEXT_FLUSH_INTERVAL_MS = 200;

export interface StreamingTextPersistenceOptions {
  /** 0 disables deferred delta persistence (default for bare upstream unit tests). */
  readonly flushIntervalMs: number;
}

export const StreamingTextPersistenceConfig = Context.Reference<StreamingTextPersistenceOptions>(
  "t3/orchestration-v2/StreamingTextPersistenceFork/Config",
  { defaultValue: () => ({ flushIntervalMs: 0 }) },
);

export const layerLive = (flushIntervalMs = DEFAULT_STREAMING_TEXT_FLUSH_INTERVAL_MS) =>
  Layer.succeed(StreamingTextPersistenceConfig, { flushIntervalMs });

type StreamableTextEvent =
  | Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }>
  | Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>;

const encodeMessageJson = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const encodeTurnItemJson = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const decodeMessageJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeTurnItemJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

function entityKeyForEvent(event: OrchestrationV2DomainEvent): string | null {
  if (event.type === "message.updated") return `message:${event.payload.id}`;
  if (event.type === "turn-item.updated") return `turn_item:${event.payload.id}`;
  return null;
}

export function isStreamableTextEvent(
  event: OrchestrationV2DomainEvent,
): event is StreamableTextEvent {
  if (event.type === "message.updated") {
    return event.payload.role === "assistant" && event.payload.streaming === true;
  }
  if (event.type === "turn-item.updated") {
    return (
      (event.payload.type === "assistant_message" || event.payload.type === "reasoning") &&
      event.payload.streaming === true &&
      event.payload.status === "running"
    );
  }
  return false;
}

function eventText(event: StreamableTextEvent): string {
  if (event.type === "message.updated") return event.payload.text;
  if (event.payload.type === "assistant_message" || event.payload.type === "reasoning") {
    return event.payload.text;
  }
  return "";
}

function encodeBaseJsonWithoutText(event: StreamableTextEvent): string {
  if (event.type === "message.updated") {
    return encodeMessageJson({ ...event.payload, text: "" });
  }
  if (event.payload.type === "assistant_message" || event.payload.type === "reasoning") {
    return encodeTurnItemJson({ ...event.payload, text: "" });
  }
  return encodeTurnItemJson(event.payload);
}

interface BufferedEntity {
  readonly key: string;
  readonly entityType: "message" | "turn_item";
  readonly entityId: string;
  readonly threadId: ThreadId;
  latestEvent: StreamableTextEvent;
  persistedText: string;
  persistedChunks: number;
  dirty: boolean;
}

export interface StreamingTextPersistenceForkShape {
  readonly enabled: boolean;
  /** Buffer pure streaming text events, publish live immediately, and schedule a 200 ms delta flush. */
  readonly tryBuffer: (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent> | undefined>;
  /** Prepare for a non-buffered SQLite commit: drop superseded buffers and return delta keys to clean up. */
  readonly beforeCommit: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => Effect.Effect<{
    readonly cleanupKeys: ReadonlyArray<string>;
    readonly minSequenceFloor: number | undefined;
  }>;
  /** Advance sqlite_sequence inside the commit transaction when live streaming bumped the sequence floor. */
  readonly alignSequenceInTransaction: (
    minSequenceFloor: number | undefined,
    cleanupKeys: ReadonlyArray<string>,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Record the highest sequence committed to SQLite so live sequences stay strictly monotonic. */
  readonly observeCommitted: (events: ReadonlyArray<OrchestrationV2StoredEvent>) => void;
  /** Flush all dirty buffered deltas immediately (used on shutdown and in tests). */
  readonly flushNow: Effect.Effect<void>;
}

const DISABLED: StreamingTextPersistenceForkShape = {
  enabled: false,
  tryBuffer: () => Effect.undefined,
  beforeCommit: () => Effect.succeed({ cleanupKeys: [], minSequenceFloor: undefined }),
  alignSequenceInTransaction: () => Effect.void,
  observeCommitted: () => {},
  flushNow: Effect.void,
};

export const makeStreamingTextPersistence = Effect.fn("StreamingTextPersistenceFork.make")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly latestSequence: () => Effect.Effect<number>;
    readonly publishLive: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<void>;
  }) {
    const { flushIntervalMs } = yield* StreamingTextPersistenceConfig;
    if (flushIntervalMs <= 0) return DISABLED;

    const scope = yield* Effect.scope;
    const flushLock = yield* Semaphore.make(1);
    const entities = new Map<string, BufferedEntity>();
    const persistedKeys = new Set<string>();
    let liveSequenceFloor: number | undefined;
    let lastDbSequence = 0;
    let flushScheduled = false;
    let timerFiber: Fiber.Fiber<void, never> | undefined;

    const ensureFloor = Effect.fnUntraced(function* () {
      if (liveSequenceFloor !== undefined) return liveSequenceFloor;
      const latest = yield* input.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      lastDbSequence = Math.max(lastDbSequence, latest);
      liveSequenceFloor = Math.max(liveSequenceFloor ?? 0, latest);
      return liveSequenceFloor;
    });

    const flushDirtyLocked = Effect.fnUntraced(function* () {
      const rowsToWrite: Array<{
        readonly key: string;
        readonly chunkSeq: number;
        readonly entityType: "message" | "turn_item";
        readonly entityId: string;
        readonly threadId: ThreadId;
        readonly updatedAt: string;
        readonly baseJson: string | null;
        readonly deltaText: string;
        readonly nextText: string;
        readonly entity: BufferedEntity;
      }> = [];

      for (const entity of entities.values()) {
        if (!entity.dirty) continue;
        const nextText = eventText(entity.latestEvent);
        const isInitial = entity.persistedChunks === 0;
        const isAppend = !isInitial && extendsPrefix(nextText, entity.persistedText);
        const deltaText = isAppend ? nextText.slice(entity.persistedText.length) : nextText;
        if (!isInitial && isAppend && deltaText.length === 0) {
          entity.dirty = false;
          continue;
        }
        rowsToWrite.push({
          key: entity.key,
          chunkSeq: entity.persistedChunks,
          entityType: entity.entityType,
          entityId: entity.entityId,
          threadId: entity.threadId,
          updatedAt: DateTime.formatIso(entity.latestEvent.occurredAt),
          baseJson: isInitial || !isAppend ? encodeBaseJsonWithoutText(entity.latestEvent) : null,
          deltaText,
          nextText,
          entity,
        });
      }

      if (rowsToWrite.length === 0) return;

      yield* input.sql
        .withTransaction(
          Effect.forEach(
            rowsToWrite,
            (row) =>
              input.sql`
              INSERT OR REPLACE INTO fork_streaming_text_deltas (
                entity_key,
                chunk_seq,
                entity_type,
                entity_id,
                thread_id,
                updated_at,
                base_json,
                delta_text
              ) VALUES (
                ${row.key},
                ${row.chunkSeq},
                ${row.entityType},
                ${row.entityId},
                ${row.threadId},
                ${row.updatedAt},
                ${row.baseJson},
                ${row.deltaText}
              )
            `,
            { discard: true },
          ),
        )
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const row of rowsToWrite) {
                row.entity.persistedText = row.nextText;
                row.entity.persistedChunks = row.chunkSeq + 1;
                row.entity.dirty = false;
                persistedKeys.add(row.key);
              }
            }),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Failed to flush streaming text deltas", { cause }),
          ),
        );
    });

    const flushNow = flushLock.withPermit(
      Effect.suspend(() => {
        flushScheduled = false;
        return flushDirtyLocked();
      }),
    );

    const scheduleFlush = Effect.sync(() => {
      if (flushScheduled) return false;
      flushScheduled = true;
      return true;
    }).pipe(
      Effect.flatMap((shouldSchedule) => {
        if (!shouldSchedule) return Effect.void;
        return Effect.sleep(Duration.millis(flushIntervalMs)).pipe(
          Effect.andThen(flushNow),
          Effect.forkIn(scope),
          Effect.tap((fiber) =>
            Effect.sync(() => {
              timerFiber = fiber;
            }),
          ),
          Effect.asVoid,
        );
      }),
    );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (timerFiber !== undefined) {
          yield* Fiber.interrupt(timerFiber);
          timerFiber = undefined;
        }
        yield* flushNow;
      }),
    );

    const tryBuffer: StreamingTextPersistenceForkShape["tryBuffer"] = Effect.fnUntraced(
      function* (events) {
        if (events.length === 0 || !events.every(isStreamableTextEvent)) return undefined;
        const baseSeq = yield* ensureFloor();
        const stored: Array<OrchestrationV2StoredEvent> = [];
        let seq = baseSeq;

        for (const event of events) {
          const key = entityKeyForEvent(event)!;
          const existing = entities.get(key);
          if (existing !== undefined) {
            existing.latestEvent = event;
            existing.dirty = true;
          } else {
            entities.set(key, {
              key,
              entityType: event.type === "message.updated" ? "message" : "turn_item",
              entityId: event.payload.id,
              threadId: event.threadId,
              latestEvent: event,
              persistedText: "",
              persistedChunks: 0,
              dirty: true,
            });
          }
          seq += 1;
          stored.push({
            sequence: seq,
            commandId: null,
            event,
          });
        }
        liveSequenceFloor = seq;
        yield* input.publishLive(stored);
        yield* scheduleFlush;
        return stored;
      },
    );

    const beforeCommit: StreamingTextPersistenceForkShape["beforeCommit"] = (events) =>
      Effect.sync(() => {
        const cleanupKeys: Array<string> = [];
        for (const event of events) {
          const key = entityKeyForEvent(event);
          if (key === null) continue;
          if (entities.delete(key) || persistedKeys.has(key)) {
            if (persistedKeys.has(key)) {
              cleanupKeys.push(key);
            }
          }
        }
        const minSequenceFloor =
          liveSequenceFloor !== undefined && liveSequenceFloor > lastDbSequence
            ? liveSequenceFloor
            : undefined;
        return { cleanupKeys, minSequenceFloor };
      });

    const alignSequenceInTransaction: StreamingTextPersistenceForkShape["alignSequenceInTransaction"] =
      Effect.fnUntraced(function* (minSequenceFloor, cleanupKeys) {
        if (minSequenceFloor !== undefined && minSequenceFloor > lastDbSequence) {
          // Ensure the next AUTOINCREMENT sequence in orchestration_events is strictly above any
          // ephemeral live sequence already published to clients.
          yield* input.sql`
          UPDATE sqlite_sequence
          SET seq = MAX(seq, ${minSequenceFloor})
          WHERE name = 'orchestration_events'
        `;
          yield* input.sql`
          INSERT INTO sqlite_sequence (name, seq)
          SELECT 'orchestration_events', ${minSequenceFloor}
          WHERE changes() = 0
        `;
          lastDbSequence = Math.max(lastDbSequence, minSequenceFloor);
        }
        if (cleanupKeys.length > 0) {
          yield* input.sql`
          DELETE FROM fork_streaming_text_deltas
          WHERE entity_key IN ${input.sql.in(cleanupKeys)}
        `;
          for (const key of cleanupKeys) persistedKeys.delete(key);
        }
      });

    const observeCommitted: StreamingTextPersistenceForkShape["observeCommitted"] = (events) => {
      for (const stored of events) {
        if (stored.sequence > lastDbSequence) lastDbSequence = stored.sequence;
        if (liveSequenceFloor === undefined || stored.sequence > liveSequenceFloor) {
          liveSequenceFloor = stored.sequence;
        }
      }
    };

    return {
      enabled: true,
      tryBuffer,
      beforeCommit,
      alignSequenceInTransaction,
      observeCommitted,
      flushNow,
    } satisfies StreamingTextPersistenceForkShape;
  },
);

interface DeltaRow {
  readonly entity_key: string;
  readonly chunk_seq: number;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly thread_id: string;
  readonly updated_at: string;
  readonly base_json: string | null;
  readonly delta_text: string;
}

/**
 * Reconstructs any streaming assistant messages/turn-items left in `fork_streaming_text_deltas`
 * after an unclean shutdown (SIGKILL) and folds them into the projection tables.
 */
export const reconcileStreamingTextDeltas = Effect.fn(
  "StreamingTextPersistenceFork.reconcileStreamingTextDeltas",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const exists = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fork_streaming_text_deltas'
  `;
  if (exists.length === 0) return 0;

  const rows = yield* sql<DeltaRow>`
    SELECT entity_key, chunk_seq, entity_type, entity_id, thread_id, updated_at, base_json, delta_text
    FROM fork_streaming_text_deltas
    ORDER BY entity_key ASC, chunk_seq ASC
  `;
  if (rows.length === 0) return 0;

  const grouped = new Map<string, Array<DeltaRow>>();
  for (const row of rows) {
    const list = grouped.get(row.entity_key);
    if (list) list.push(row);
    else grouped.set(row.entity_key, [row]);
  }

  let reconciled = 0;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const chunks of grouped.values()) {
        let baseJson: string | null = null;
        let text = "";
        let lastRow = chunks[0]!;
        for (const chunk of chunks) {
          lastRow = chunk;
          if (chunk.base_json !== null) {
            baseJson = chunk.base_json;
            text = chunk.delta_text;
          } else {
            text += chunk.delta_text;
          }
        }
        if (baseJson === null) continue;

        if (lastRow.entity_type === "message") {
          const decoded: OrchestrationV2ConversationMessage = decodeMessageJson(baseJson);
          const rebuilt: OrchestrationV2ConversationMessage = {
            ...decoded,
            text,
            updatedAt: DateTime.makeUnsafe(lastRow.updated_at),
          };
          const payloadJson = encodeMessageJson(rebuilt);
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming,
              created_at, updated_at, payload_json, search_text, cjk_bigrams
            ) VALUES (
              ${rebuilt.id},
              ${rebuilt.threadId},
              ${rebuilt.runId},
              ${rebuilt.nodeId},
              ${rebuilt.role},
              ${rebuilt.streaming ? 1 : 0},
              ${DateTime.formatIso(rebuilt.createdAt)},
              ${lastRow.updated_at},
              ${payloadJson},
              NULL,
              NULL
            )
            ON CONFLICT(message_id) DO UPDATE SET
              updated_at = excluded.updated_at,
              payload_json = excluded.payload_json
            WHERE streaming = 1
          `;
          reconciled++;
        } else if (lastRow.entity_type === "turn_item") {
          const decoded: OrchestrationV2TurnItem = decodeTurnItemJson(baseJson);
          if (decoded.type !== "assistant_message" && decoded.type !== "reasoning") continue;
          const rebuilt: OrchestrationV2TurnItem = {
            ...decoded,
            text,
            updatedAt: DateTime.makeUnsafe(lastRow.updated_at),
          };
          const payloadJson = encodeTurnItemJson(rebuilt);
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
            ) VALUES (
              ${rebuilt.id},
              ${rebuilt.threadId},
              ${rebuilt.runId},
              ${rebuilt.nodeId},
              ${rebuilt.providerThreadId},
              ${rebuilt.providerTurnId},
              ${rebuilt.parentItemId},
              ${rebuilt.ordinal},
              ${rebuilt.type},
              ${rebuilt.status},
              ${lastRow.updated_at},
              ${payloadJson},
              0
            )
            ON CONFLICT(turn_item_id) DO UPDATE SET
              updated_at = excluded.updated_at,
              payload_json = excluded.payload_json
            WHERE status = 'running'
          `;
          reconciled++;
        }
      }
      yield* sql`DELETE FROM fork_streaming_text_deltas`;
    }),
  );

  return reconciled;
});
