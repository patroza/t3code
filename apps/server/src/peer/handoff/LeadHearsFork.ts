/**
 * Fork: brings what the user writes to a thread under a lead to that lead, here or on a linked
 * machine. It waits in the table of family links under a state of its own, so a machine that is off
 * gets it later. How far this has read the events is kept as well, to go on from there after a
 * restart or a failed read.
 */
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FamilyThread, ThreadFamilyResult } from "@t3tools/contracts/familyLinksFork";
import { SaidToThread } from "@t3tools/contracts/leadPlaceFork";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isLeadThread, LED_BY_TAG_PREFIX, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadFamilyTool } from "../../mcp/ThreadFamilyTool.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { childOf, parentOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import {
  heardEvent,
  heardItem,
  isUsersOwnWords,
  saidBy,
} from "../../orchestration-v2/LeadHeardFork.ts";
import { chosenLead, placeOf } from "../../orchestration-v2/LeadOldPlaceFork.ts";
import { leadThreadsOn } from "../../orchestration-v2/LeadThreadTurnFork.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import { familyScope } from "./FamilyLinksFork.ts";

const LOOK_EVERY = "10 seconds";
const FIRST_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 5 * 60_000;
/** After that it is old news to the lead. */
const KEPT_FOR = { days: 7 } as const;
const MAX_STEPS = 16;
/** How far this has read. After longer without it, such as on an older version, the rest is old. */
const READ_NAME = "fork:lead-hears";
const MAX_CATCH_UP = 20_000;

const SaidJson = Schema.fromJsonString(SaidToThread);
const encodeSaid = Schema.encodeEffect(SaidJson);
const decodeSaid = Schema.decodeEffect(SaidJson);

interface Row {
  readonly id: string;
  readonly moved_thread_id: ThreadId;
  readonly environment_id: EnvironmentId;
  readonly thread_id: ThreadId;
  readonly change_json: string;
  readonly attempts: number;
}

type Written = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

const answer = (reply: ThreadFamilyResult): ThreadFamilyResult => reply;

/**
 * Whether the database failed, such as a busy one, and not what was read from it. SQLite's plain
 * error (1) is about the content, such as JSON it cannot read.
 */
const isDatabaseFailure = (error: unknown): boolean => {
  let isSql = false;
  const seen = new Set<unknown>();
  for (let at = error; Predicate.isObject(at) && !seen.has(at); at = at.cause) {
    seen.add(at);
    if (typeof at.errcode === "number") return (at.errcode & 0xff) !== 1;
    isSql ||= SqlError.isSqlError(at);
  }
  return isSql;
};

export class LeadHears extends Context.Service<
  LeadHears,
  {
    /** From another machine's thread under a lead here. `isLimited`: a link below full access. */
    readonly receive: (
      link: { readonly sessionId: string; readonly isLimited: boolean },
      leadId: ThreadId,
      said: SaidToThread,
    ) => Effect.Effect<ThreadFamilyResult, OrchestratorMcpFailure>;
    /** One try for everything that waits. */
    readonly look: Effect.Effect<void>;
  }
>()("t3/peer/handoff/LeadHearsFork/LeadHears") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const here = yield* environment.getEnvironmentId;
  const oneLook = yield* Semaphore.make(1);
  const oneWrite = yield* Semaphore.make(1);

  const threadOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    if ((yield* threads.getThreadShell(threadId)) === null) return null;
    return (yield* threads.getThreadRecords(threadId, [])).thread;
  });

  /** The thread right above: the lead the user chose, before the one that started the thread. */
  const above = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const tag = ledByTagOf(thread);
    if (tag === null) return parentOf(thread, here);
    const lead = chosenLead(thread);
    if (lead !== null) return lead;
    // The tag alone names no machine.
    const [only, ...others] = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE substr(thread_id, -48) = ${tag.slice(LED_BY_TAG_PREFIX.length)}`.pipe(
      NodeSqliteClient.readOnly,
    );
    return only === undefined || others.length > 0
      ? null
      : { environmentId: here, threadId: ThreadId.make(only.thread_id) };
  });

  /**
   * The nearest lead above, if it was that already at `saidAt`: a message can come by again later,
   * and a new lead must not hear old words. Of a parent on another machine, that machine knows if
   * it is a lead.
   */
  const leadAbove = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread, saidAt: number) {
    let at = thread;
    for (let step = 0; step < MAX_STEPS; step++) {
      const next: FamilyThread | null = yield* above(at);
      const place = placeOf(at);
      if (place?.lead.threadId === next?.threadId && Date.parse(place?.since ?? "") > saidAt)
        return null;
      if (next === null || next.environmentId !== here) return next;
      const parent: OrchestrationV2AppThread | null = yield* threadOf(next.threadId);
      if (parent === null) return null;
      // A copy a move left behind knows the way on.
      if (parent.handoff?.state === "departed") return next;
      if (isLeadThread(parent))
        return parent.leadSince != null && DateTime.toEpochMillis(parent.leadSince) > saidAt
          ? null
          : next;
      at = parent;
    }
    return null;
  });

  /** `isWayUp`: when the thread is no lead itself, the lead above it hears it. */
  const write = Effect.fn("LeadHears.write")(function* (
    threadId: ThreadId,
    said: SaidToThread,
    isWayUp: boolean,
  ) {
    if (!leadThreadsOn()) return answer({ state: "applied" });
    let leadId = threadId;
    let lead = yield* threadOf(leadId);
    const isGone = lead?.handoff?.state === "departing" || lead?.handoff?.state === "departed";
    if (isWayUp && lead !== null && lead.deletedAt === null && !isGone && !isLeadThread(lead)) {
      const next = yield* leadAbove(lead, Date.parse(said.at));
      if (next === null) return answer({ state: "applied" });
      if (next.environmentId !== here) {
        const to = { ...next, label: "", title: "" };
        return answer({ state: "moving", moved: [{ threadId, to }] });
      }
      leadId = next.threadId;
      lead = yield* threadOf(leadId);
    }
    if (lead === null || lead.deletedAt !== null) return answer({ state: "applied" });
    const { handoff } = lead;
    if (handoff?.state === "departing") return answer({ state: "moving" });
    if (handoff?.state === "departed") {
      const { environmentId, threadId: there, label } = handoff;
      const to = { environmentId, threadId: there, label, title: lead.title };
      return answer({ state: "moving", moved: [{ threadId, to }] });
    }
    if (lead.archivedAt !== null || !isLeadThread(lead)) return answer({ state: "applied" });
    const now = yield* DateTime.now;
    const item = heardItem(leadId, said, now);
    yield* oneWrite.withPermit(
      Effect.gen(function* () {
        // Its message can be reported again, by then maybe already told.
        const known = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}`;
        if (known.length === 0) yield* sink.write({ events: [heardEvent(item, now)] });
      }),
    );
    return answer({ state: "applied" });
  });

  const tellPeer = Effect.fnUntraced(function* (row: Row, said: SaidToThread) {
    const thread = yield* threadOf(row.moved_thread_id);
    if (thread === null) return answer({ state: "applied" });
    return yield* forwarding
      .call(familyScope(here, thread), ThreadFamilyTool, row.environment_id, {
        threadId: row.thread_id,
        change: { type: "said", said },
      })
      .pipe(
        // An older machine or one that is off may take it later. A link that may not never will.
        Effect.catch((failure) =>
          Effect.succeed(
            answer({ state: failure.code === "capability_denied" ? "refused" : "moving" }),
          ),
        ),
      );
  });

  const drop = (row: Row) => sql`DELETE FROM t3_fork_family_updates WHERE id = ${row.id}`;

  const send = Effect.fn("LeadHears.send")(function* (row: Row) {
    const said = yield* decodeSaid(row.change_json);
    const now = yield* DateTime.now;
    if (DateTime.isLessThan(DateTime.makeUnsafe(said.at), DateTime.subtract(now, KEPT_FOR)))
      return yield* drop(row);
    const reply =
      row.environment_id === here
        ? yield* write(row.thread_id, said, true)
        : yield* tellPeer(row, said);
    if (reply.state === "applied" || reply.state === "refused") return yield* drop(row);
    const to = reply.moved?.[0]?.to;
    if (to !== undefined)
      return yield* sql`
        UPDATE t3_fork_family_updates
        SET environment_id = ${to.environmentId}, thread_id = ${to.threadId}, attempts = 0,
          next_at = ''
        WHERE id = ${row.id}`;
    const delay = Math.min(FIRST_RETRY_MS * 2 ** Math.min(row.attempts, 10), LONGEST_RETRY_MS);
    return yield* sql`
      UPDATE t3_fork_family_updates SET attempts = ${row.attempts + 1},
        next_at = ${DateTime.formatIso(DateTime.add(now, { milliseconds: delay }))}
      WHERE id = ${row.id}`;
  });

  const look = oneLook
    .withPermit(
      Effect.gen(function* () {
        const rows = yield* sql<Row>`
          SELECT * FROM t3_fork_family_updates
          WHERE state = 'said' AND next_at <= ${DateTime.formatIso(yield* DateTime.now)}
          ORDER BY rowid`;
        for (const row of rows)
          yield* send(row).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("lead-hears.send-failed", { id: row.id, cause }),
            ),
          );
      }),
    )
    .pipe(Effect.ignoreCause({ log: true }));

  /** Passes on a message of the user's, once its thread has it. Anything else does nothing. */
  const note = Effect.fn("LeadHears.note")(
    function* (item: Written) {
      if (!leadThreadsOn() || item.createdBy !== "user" || item.runId === null) return;
      if (item.status !== "completed") return;
      const thread = yield* threadOf(item.threadId);
      if (thread === null) return;
      const saidAt = DateTime.toEpochMillis(item.completedAt ?? item.updatedAt);
      const lead = yield* leadAbove(thread, saidAt);
      if (lead === null) return;
      const { runs } = yield* threads.getThreadRecords(item.threadId, ["runs"], {
        runIds: [item.runId],
      });
      const { messageId } = item;
      const message = (yield* threads.getMessagesById(item.threadId, [messageId])).get(messageId);
      if (!isUsersOwnWords(item, runs[0], message?.source)) return;
      const said = saidBy(item, { environmentId: here, threadId: thread.id, title: thread.title });
      yield* sql`
        INSERT INTO t3_fork_family_updates
          (id, moved_thread_id, environment_id, thread_id, change_json, state, next_at)
        VALUES (${`said:${item.messageId}`}, ${thread.id}, ${lead.environmentId},
          ${lead.threadId}, ${yield* encodeSaid(said)}, 'said', '')
        ON CONFLICT (id) DO NOTHING`;
      // Another machine can be slow to answer, and the next message must not wait for that.
      if (lead.environmentId === here) yield* look;
    },
    Effect.retry({ times: 2, schedule: Schedule.spaced("1 second"), while: isDatabaseFailure }),
  );

  const receive: LeadHears["Service"]["receive"] = Effect.fn("LeadHears.receive")(
    function* ({ sessionId, isLimited }, leadId, said) {
      const lead = yield* threadOf(leadId);
      // A limited link may speak only to leads it brought, or for threads the lead started there.
      const isBrought = isLimited && lead?.linkOrigin?.sessionId === sessionId;
      if (lead !== null && isLimited && !isBrought) {
        const { subagents } = yield* threads.getThreadRecords(leadId, ["subagents"]);
        const isIts = subagents.some((task) => {
          const child = childOf(task, here);
          return child?.environmentId === said.environmentId && child.threadId === said.threadId;
        });
        if (!isIts) return answer({ state: "refused" });
      }
      return yield* write(leadId, said, !isBrought);
    },
    Effect.catch((cause) =>
      Effect.logWarning("lead-hears.receive-failed", { cause }).pipe(
        Effect.andThen(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The lead could not be told yet.",
          }),
        ),
      ),
    ),
  );

  const begin = Effect.gen(function* () {
    const latest = yield* sink.latestSequence();
    const [row] = yield* sql<{ readonly last_sequence: number }>`
      SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = ${READ_NAME}`;
    const last = Math.min(latest, row?.last_sequence ?? latest);
    const first = Math.max(last, latest - MAX_CATCH_UP);
    if (first > last)
      yield* Effect.logWarning("lead-hears.too-far-behind", {
        skippedEvents: first - last,
        afterSequence: last,
        throughSequence: first,
      });
    return first;
  });
  // Read right now, so that nothing falls between this and the start of the work below.
  let read = yield* begin.pipe(Effect.orElseSucceed(() => null));
  let stored: number | null = null;
  const storeRead = Effect.suspend(() => {
    const now = read;
    if (now === null || now === stored) return Effect.void;
    return DateTime.now.pipe(
      Effect.flatMap(
        (at) => sql`
          INSERT INTO orchestration_v2_projection_metadata
            (projection_name, schema_version, last_sequence, updated_at)
          VALUES (${READ_NAME}, ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION}, ${now},
            ${DateTime.formatIso(at)})
          ON CONFLICT (projection_name) DO UPDATE SET
            last_sequence = excluded.last_sequence, updated_at = excluded.updated_at`,
      ),
      Effect.andThen(Effect.sync(() => void (stored = now))),
    );
  }).pipe(Effect.ignoreCause({ log: true }));

  const follow = (range: { readonly afterSequence: number; readonly throughSequence?: number }) =>
    Stream.runForEach(sink.stream({ ...range, reactor: "withTurnItems" }), ({ sequence, event }) =>
      (event.type === "turn-item.updated" && event.payload.type === "user_message"
        ? note(event.payload)
        : Effect.void
      ).pipe(Effect.andThen(Effect.sync(() => void (read = sequence)))),
    ).pipe(
      Effect.catchDefect((cause) => Effect.fail(new EventSink.EventSinkStreamError({ cause }))),
    );

  /**
   * Events are read a page at a time, and one that cannot be read fails all of its page. So this
   * catches up one by one, and leaves out only those that keep failing by themselves.
   */
  const catchUpOneByOne = Effect.gen(function* () {
    const latest = yield* sink.latestSequence();
    for (let at = (read ?? latest) + 1; at <= latest; at++) {
      yield* follow({ afterSequence: at - 1, throughSequence: at }).pipe(
        Effect.retry({
          times: 2,
          schedule: Schedule.spaced("100 millis"),
          while: (error) => !isDatabaseFailure(error),
        }),
        Effect.catchIf(
          (error) => !isDatabaseFailure(error),
          (cause) => Effect.logWarning("lead-hears.event-skipped", { sequence: at, cause }),
        ),
      );
      read = at;
    }
  });

  const listen = Effect.gen(function* () {
    read ??= yield* begin;
    yield* follow({ afterSequence: read });
  }).pipe(
    Effect.catchIf(
      (error) => !isDatabaseFailure(error),
      () => catchUpOneByOne,
    ),
    Effect.ignoreCause({ log: true }),
  );

  yield* Effect.addFinalizer(() => storeRead);
  yield* forkParked(listen.pipe(Effect.andThen(Effect.sleep(LOOK_EVERY)), Effect.forever));
  yield* forkParked(
    look.pipe(Effect.andThen(storeRead), Effect.andThen(Effect.sleep(LOOK_EVERY)), Effect.forever),
  );

  return LeadHears.of({ receive, look });
});

export const layer = Layer.effect(LeadHears, make);
