// End-to-end provider-path SQLite write-volume benchmark (SHOP-1605).
// Run from apps/server: T3CODE_PROVIDER_COMMIT_BATCH_WINDOW_MS=150 node scripts/bench-e2e-provider.ts

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../src/config.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderEventIngestor from "../src/orchestration-v2/ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import { makeAssistantStreamingFilter } from "../src/orchestration-v2/assistantStreaming.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import {
  makeMessage,
  makeNode,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../testkit/PersistenceFixtures.ts";

interface ProcIo {
  readonly wchar: number;
  readonly syscw: number;
  readonly writeBytes: number;
}

const readProcIo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString("/proc/self/io");
  const values = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [key, raw] = line.split(":");
    if (key && raw) values.set(key.trim(), Number(raw.trim()));
  }
  return {
    wchar: values.get("wchar") ?? 0,
    syscw: values.get("syscw") ?? 0,
    writeBytes: values.get("write_bytes") ?? 0,
  } satisfies ProcIo;
});

const fileSizeOrZero = Effect.fn("BenchE2eProvider.fileSizeOrZero")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(filePath).pipe(Effect.option);
  return info._tag === "Some" ? Number(info.value.size) : 0;
});

const SHAPE = (process.env.BENCH_SHAPE ?? "baseline") as "baseline" | "pr746";
const SEED_THREADS = Number(process.env.BENCH_SEED_THREADS ?? 100);
const ACTIVE_THREADS = Number(process.env.BENCH_ACTIVE_THREADS ?? 10);
const TURNS_PER_THREAD = Number(process.env.BENCH_TURNS_PER_THREAD ?? 4);
const TOOLS_PER_TURN = Number(process.env.BENCH_TOOLS_PER_TURN ?? 4);
const TOOL_OUTPUT_CHUNKS = Number(process.env.BENCH_TOOL_OUTPUT_CHUNKS ?? 6);
const REASONING_CHUNKS = Number(process.env.BENCH_REASONING_CHUNKS ?? 12);
const ASSISTANT_CHUNKS = Number(process.env.BENCH_ASSISTANT_CHUNKS ?? 40);
const CHUNK_INTERVAL_MS = Number(process.env.BENCH_CHUNK_INTERVAL_MS ?? 50);
const CHUNK_CHARS = Number(process.env.BENCH_CHUNK_CHARS ?? 120);

function makeChunkText(prefix: string, chars: number): string {
  const unit = "lorem ipsum dolor sit amet consectetur adipiscing elit ";
  let out = prefix;
  while (out.length < chars) out += unit;
  return out.slice(0, chars);
}

const makeLayers = (dbPath: string) => {
  const database = SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
  const eventStore = EventStore.layer.pipe(Layer.provideMerge(database));
  const projectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(database),
  );
  const projectStore = ProjectStore.layer.pipe(Layer.provideMerge(database));
  const turnItemPositions = TurnItemPositionStore.layer.pipe(Layer.provideMerge(database));
  const effectOutbox = EffectOutbox.layer.pipe(Layer.provideMerge(database));
  const commandReceiptStore = CommandReceiptStore.layer.pipe(Layer.provideMerge(database));
  const stores = Layer.mergeAll(
    database,
    eventStore,
    projectionStore,
    projectStore,
    turnItemPositions,
    effectOutbox,
    commandReceiptStore,
    ThreadViewers.layer,
  );
  const eventSink = EventSink.layer.pipe(Layer.provideMerge(stores));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "bench-e2e-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const threadCommands = ThreadCommandExecutor.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(stores, eventSink)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        eventSink,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        threadCommands,
        ProviderInstanceRegistry.layerEmpty,
        git,
        NodeCrypto.layer,
      ),
    ),
  );
};

interface StreamEvent {
  readonly delayMs: number;
  readonly event: ProviderAdapter.ProviderAdapterEvent;
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectory({ prefix: "t3-bench-e2e-" });
  const dbPath = path.join(tempDir, "statev2.sqlite");

  try {
    const projectId = ProjectId.make("project-bench");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claude-bench");

    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const sql = yield* SqlClient.SqlClient;

      // 1. Seed background threads + active threads
      const baseTime = DateTime.makeUnsafe("2026-12-23T12:00:00.000Z");
      let seedTick = 0;
      const nextSeedTime = () => DateTime.add(baseTime, { milliseconds: ++seedTick * 10 });

      for (let i = 0; i < SEED_THREADS; i++) {
        const now = nextSeedTime();
        const threadId = ThreadId.make(`seed-thread-${i}`);
        const ptId = ProviderThreadId.make(`seed-pt-${i}`);
        const runId = RunId.make(`seed-run-${i}`);
        const uMsgId = MessageId.make(`seed-u-${i}`);
        const aMsgId = MessageId.make(`seed-a-${i}`);
        const nodeId = NodeId.make(`seed-n-${i}`);
        const itemId = TurnItemId.make(`seed-i-${i}`);
        const text = makeChunkText(`seed-${i}: `, 1200);
        const batch: Array<OrchestrationV2DomainEvent> = [
          threadCreatedEvent(
            `seed-e-th-${i}`,
            makeThread(threadId, now, { projectId, activeProviderThreadId: ptId }),
          ),
          providerThreadUpdatedEvent(
            `seed-e-pt-${i}`,
            makeProviderThread(threadId, ptId, now),
            now,
          ),
          runEvent(
            `seed-e-rc-${i}`,
            "run.created",
            makeRun(threadId, runId, now, {
              providerThreadId: ptId,
              userMessageId: uMsgId,
              rootNodeId: nodeId,
              status: "completed",
            }),
            now,
          ),
          messageUpdatedEvent(
            `seed-e-um-${i}`,
            makeMessage(threadId, uMsgId, now, { role: "user", runId, text: `Seed prompt ${i}` }),
            now,
          ),
          nodeUpdatedEvent(
            `seed-e-nd-${i}`,
            makeNode(threadId, nodeId, now, { runId, providerThreadId: ptId, status: "completed" }),
            now,
          ),
          messageUpdatedEvent(
            `seed-e-am-${i}`,
            makeMessage(threadId, aMsgId, now, {
              role: "assistant",
              runId,
              nodeId,
              text,
              streaming: false,
            }),
            now,
          ),
          turnItemUpdatedEvent(
            `seed-e-ti-${i}`,
            makeTurnItem(threadId, itemId, now, {
              type: "assistant_message",
              messageId: aMsgId,
              runId,
              nodeId,
              providerThreadId: ptId,
              ordinal: 1,
              status: "completed",
              text,
              streaming: false,
            }),
            now,
          ),
        ];
        yield* sink.write({ events: batch });
      }

      const activeThreads: Array<{ threadId: ThreadId; ptId: ProviderThreadId }> = [];
      for (let t = 0; t < ACTIVE_THREADS; t++) {
        const now = nextSeedTime();
        const threadId = ThreadId.make(`active-thread-${t}`);
        const ptId = ProviderThreadId.make(`active-pt-${t}`);
        activeThreads.push({ threadId, ptId });
        yield* sink.write({
          events: [
            threadCreatedEvent(
              `active-e-th-${t}`,
              makeThread(threadId, now, { projectId, activeProviderThreadId: ptId }),
            ),
            providerThreadUpdatedEvent(
              `active-e-pt-${t}`,
              makeProviderThread(threadId, ptId, now),
              now,
            ),
          ],
        });
      }

      // Checkpoint seed data cleanly so measurement starts from a clean WAL.
      yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
      const seedSeqRows = yield* sql.unsafe<{ max_seq: number }>(
        "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM orchestration_events",
      );
      const seedMaxSeq = Number(seedSeqRows[0]?.max_seq ?? 0);

      const beforeIo = yield* readProcIo;
      const startedAtMs = yield* Clock.currentTimeMillis;
      let logicalBytes = 0;
      let rawProviderEvents = 0;
      let deliveredProviderEvents = 0;

      // 2. Run ACTIVE_THREADS concurrently through consumeProviderEvents
      yield* Effect.forEach(
        activeThreads,
        ({ threadId, ptId }, threadIdx) =>
          Effect.gen(function* () {
            const sessionId = ProviderSessionId.make(`session-${threadIdx}`);
            let ordinal = 0;

            for (let turn = 0; turn < TURNS_PER_THREAD; turn++) {
              const turnStart = yield* DateTime.now;
              const runId = RunId.make(`run-${threadIdx}-${turn}`);
              const userMsgId = MessageId.make(`umsg-${threadIdx}-${turn}`);
              const rootNodeId = NodeId.make(`rnode-${threadIdx}-${turn}`);
              const userPrompt = `Turn ${turn} on thread ${threadIdx}: inspect and update module ${turn}.`;
              logicalBytes += Buffer.byteLength(userPrompt, "utf8");

              const runningRun = makeRun(threadId, runId, turnStart, {
                ordinal: turn + 1,
                providerThreadId: ptId,
                userMessageId: userMsgId,
                rootNodeId,
                status: "running",
              });
              const rootNode = makeNode(threadId, rootNodeId, turnStart, {
                runId,
                providerThreadId: ptId,
                status: "running",
              });
              const runningPt = makeProviderThread(threadId, ptId, turnStart, {
                status: "active",
                lastRunOrdinal: turn + 1,
              });

              // User turn submission (command path, outside provider stream)
              yield* sink.write({
                events: [
                  runEvent(`e-rc-${threadIdx}-${turn}`, "run.created", runningRun, turnStart),
                  messageUpdatedEvent(
                    `e-um-${threadIdx}-${turn}`,
                    makeMessage(threadId, userMsgId, turnStart, {
                      role: "user",
                      runId,
                      text: userPrompt,
                    }),
                    turnStart,
                  ),
                  providerThreadUpdatedEvent(`e-pt-r-${threadIdx}-${turn}`, runningPt, turnStart),
                  nodeUpdatedEvent(`e-rn-r-${threadIdx}-${turn}`, rootNode, turnStart),
                ],
              });

              // Build provider event stream for this turn
              const events: Array<StreamEvent> = [];
              const nowAt = (offsetMs: number) =>
                DateTime.add(turnStart, { milliseconds: offsetMs });
              let offsetMs = 0;

              // 2a. Tool calls (command_execution with streaming output)
              for (let tool = 0; tool < TOOLS_PER_TURN; tool++) {
                offsetMs += CHUNK_INTERVAL_MS;
                const toolStartAt = nowAt(offsetMs);
                const toolNodeId = NodeId.make(`tnode-${threadIdx}-${turn}-${tool}`);
                const toolItemId = TurnItemId.make(`titem-${threadIdx}-${turn}-${tool}`);
                const toolOrd = ++ordinal;
                const toolNodeRunning = makeNode(threadId, toolNodeId, toolStartAt, {
                  runId,
                  parentNodeId: rootNodeId,
                  rootNodeId,
                  kind: "tool_call",
                  status: "running",
                  providerThreadId: ptId,
                });
                const toolItemRunning = makeTurnItem(threadId, toolItemId, toolStartAt, {
                  type: "command_execution",
                  runId,
                  nodeId: toolNodeId,
                  providerThreadId: ptId,
                  ordinal: toolOrd,
                  status: "running",
                  input: `rg -n "pattern_${tool}" apps/server/src`,
                  output: "",
                });

                if (SHAPE === "pr746") {
                  events.push({
                    delayMs: CHUNK_INTERVAL_MS,
                    event: {
                      type: "turn_item.updated",
                      driver,
                      turnItem: toolItemRunning,
                      toolNode: toolNodeRunning,
                    } as ProviderAdapter.ProviderAdapterEvent,
                  });
                } else {
                  events.push(
                    {
                      delayMs: CHUNK_INTERVAL_MS,
                      event: { type: "node.updated", driver, node: toolNodeRunning },
                    },
                    {
                      delayMs: 0,
                      event: { type: "turn_item.updated", driver, turnItem: toolItemRunning },
                    },
                  );
                }

                let toolOut = "";
                for (let c = 0; c < TOOL_OUTPUT_CHUNKS; c++) {
                  offsetMs += CHUNK_INTERVAL_MS;
                  toolOut += (c > 0 ? "\n" : "") + makeChunkText(`cmd-${tool}-${c}: `, 160);
                  events.push({
                    delayMs: CHUNK_INTERVAL_MS,
                    event: {
                      type: "turn_item.updated",
                      driver,
                      turnItem: {
                        ...toolItemRunning,
                        output: toolOut,
                        updatedAt: nowAt(offsetMs),
                      },
                    },
                  });
                }
                logicalBytes += Buffer.byteLength(toolOut, "utf8");

                offsetMs += CHUNK_INTERVAL_MS;
                const toolDoneAt = nowAt(offsetMs);
                const toolNodeDone = {
                  ...toolNodeRunning,
                  status: "completed" as const,
                  completedAt: toolDoneAt,
                };
                const toolItemDone = {
                  ...toolItemRunning,
                  status: "completed" as const,
                  output: toolOut,
                  exitCode: 0,
                  completedAt: toolDoneAt,
                  updatedAt: toolDoneAt,
                };
                if (SHAPE === "pr746") {
                  events.push({
                    delayMs: CHUNK_INTERVAL_MS,
                    event: {
                      type: "turn_item.updated",
                      driver,
                      turnItem: toolItemDone,
                      toolNode: toolNodeDone,
                    } as ProviderAdapter.ProviderAdapterEvent,
                  });
                } else {
                  events.push(
                    {
                      delayMs: CHUNK_INTERVAL_MS,
                      event: { type: "node.updated", driver, node: toolNodeDone },
                    },
                    {
                      delayMs: 0,
                      event: { type: "turn_item.updated", driver, turnItem: toolItemDone },
                    },
                  );
                }
              }

              // 2b. Reasoning stream (every 50 ms)
              const reasonItemId = TurnItemId.make(`reason-${threadIdx}-${turn}`);
              const reasonOrd = ++ordinal;
              let reasonText = "";
              for (let c = 0; c < REASONING_CHUNKS; c++) {
                offsetMs += CHUNK_INTERVAL_MS;
                const at = nowAt(offsetMs);
                const isFinal = c === REASONING_CHUNKS - 1;
                reasonText +=
                  (c > 0 ? (c % 6 === 0 ? "\n\n" : " ") : "") +
                  makeChunkText(`r${c}: `, CHUNK_CHARS);
                events.push({
                  delayMs: CHUNK_INTERVAL_MS,
                  event: {
                    type: "turn_item.updated",
                    driver,
                    turnItem: makeTurnItem(threadId, reasonItemId, at, {
                      type: "reasoning",
                      runId,
                      nodeId: rootNodeId,
                      providerThreadId: ptId,
                      ordinal: reasonOrd,
                      status: isFinal ? "completed" : "running",
                      text: reasonText,
                      streaming: !isFinal,
                      completedAt: isFinal ? at : null,
                    }),
                  },
                });
              }
              logicalBytes += Buffer.byteLength(reasonText, "utf8");

              // 2c. Assistant message stream (every 50 ms, paragraph break every 8 chunks = 400 ms)
              const asstNodeId = NodeId.make(`anode-${threadIdx}-${turn}`);
              const asstMsgId = MessageId.make(`amsg-${threadIdx}-${turn}`);
              const asstItemId = TurnItemId.make(`aitem-${threadIdx}-${turn}`);
              const asstOrd = ++ordinal;
              let asstText = "";
              for (let c = 0; c < ASSISTANT_CHUNKS; c++) {
                offsetMs += CHUNK_INTERVAL_MS;
                const at = nowAt(offsetMs);
                const isFinal = c === ASSISTANT_CHUNKS - 1;
                asstText +=
                  (c > 0 ? (c % 8 === 0 ? "\n\n" : " ") : "") +
                  makeChunkText(`a${c}: `, CHUNK_CHARS);
                const asstNode = makeNode(threadId, asstNodeId, at, {
                  runId,
                  parentNodeId: rootNodeId,
                  rootNodeId,
                  kind: "assistant_message",
                  status: isFinal ? "completed" : "running",
                  providerThreadId: ptId,
                  completedAt: isFinal ? at : null,
                });
                const asstMsg = makeMessage(threadId, asstMsgId, at, {
                  role: "assistant",
                  runId,
                  nodeId: asstNodeId,
                  text: asstText,
                  streaming: !isFinal,
                });
                const asstItem = makeTurnItem(threadId, asstItemId, at, {
                  type: "assistant_message",
                  messageId: asstMsgId,
                  runId,
                  nodeId: asstNodeId,
                  providerThreadId: ptId,
                  ordinal: asstOrd,
                  status: isFinal ? "completed" : "running",
                  text: asstText,
                  streaming: !isFinal,
                  completedAt: isFinal ? at : null,
                });

                if (SHAPE === "pr746" && !isFinal) {
                  events.push({
                    delayMs: CHUNK_INTERVAL_MS,
                    event: {
                      type: "turn_item.updated",
                      driver,
                      turnItem: asstItem,
                      mirrorAssistantMessage: true,
                    } as ProviderAdapter.ProviderAdapterEvent,
                  });
                } else {
                  events.push(
                    {
                      delayMs: CHUNK_INTERVAL_MS,
                      event: { type: "node.updated", driver, node: asstNode },
                    },
                    {
                      delayMs: 0,
                      event: { type: "message.updated", driver, message: asstMsg },
                    },
                    {
                      delayMs: 0,
                      event: { type: "turn_item.updated", driver, turnItem: asstItem },
                    },
                  );
                }
              }
              logicalBytes += Buffer.byteLength(asstText, "utf8");

              // Consume stream through RunExecutionService's exact consumeProviderEvents path
              const assistantStreaming = makeAssistantStreamingFilter("paragraph");
              const reservedHeldTurnItemIds = new Set<string>();
              const activeBackgroundTurnItems = new Set<string>();

              const source = Stream.fromIterable(events).pipe(
                Stream.mapEffect((item) =>
                  item.delayMs > 0
                    ? Effect.sleep(Duration.millis(item.delayMs)).pipe(Effect.as(item.event))
                    : Effect.succeed(item.event),
                ),
              );

              yield* sink.consumeProviderEvents(
                source,
                (event) =>
                  Effect.gen(function* () {
                    rawProviderEvents++;
                    const now = DateTime.toEpochMillis(yield* DateTime.now);
                    const delivered = assistantStreaming.filter(event, now);
                    if (delivered) {
                      deliveredProviderEvents++;
                      if (
                        delivered.type === "turn_item.updated" &&
                        delivered.turnItem.type === "command_execution"
                      ) {
                        if (delivered.turnItem.status === "running") {
                          activeBackgroundTurnItems.add(delivered.turnItem.id);
                        } else {
                          activeBackgroundTurnItems.delete(delivered.turnItem.id);
                        }
                      }
                      yield* ingestor.ingestNormalized({
                        providerSessionId: sessionId,
                        providerInstanceId: instanceId,
                        threadId,
                        runId,
                        event: delivered,
                      });
                    } else if (
                      event.type === "turn_item.updated" &&
                      (event.turnItem.type === "assistant_message" ||
                        event.turnItem.type === "reasoning") &&
                      event.turnItem.streaming &&
                      !reservedHeldTurnItemIds.has(event.turnItem.id)
                    ) {
                      yield* turnItemPositions.allocate({
                        threadId: event.turnItem.threadId,
                        turnItemId: event.turnItem.id,
                        runId: event.turnItem.runId,
                      });
                      reservedHeldTurnItemIds.add(event.turnItem.id);
                    }
                  }),
                Effect.succeed(false),
                Effect.fnUntraced(function* (event: ProviderAdapter.ProviderAdapterEvent) {
                  if (event.type === "node.updated" && event.node.kind === "tool_call")
                    return false;
                  if (event.type === "turn_item.updated") {
                    if ("toolNode" in event && event.toolNode !== undefined) return false;
                    if (
                      event.turnItem.type === "command_execution" &&
                      (event.turnItem.status !== "running" ||
                        !activeBackgroundTurnItems.has(event.turnItem.id))
                    ) {
                      return false;
                    }
                    if (!reservedHeldTurnItemIds.has(event.turnItem.id)) return true;
                  }
                  return !assistantStreaming.holds(
                    event,
                    DateTime.toEpochMillis(yield* DateTime.now),
                  );
                }),
                { threadId, delegated: false },
              );

              // Turn terminal finalization
              const doneNow = yield* DateTime.now;
              yield* sink.write({
                events: [
                  nodeUpdatedEvent(
                    `e-rn-d-${threadIdx}-${turn}`,
                    { ...rootNode, status: "completed", completedAt: doneNow },
                    doneNow,
                  ),
                  runEvent(
                    `e-ru-d-${threadIdx}-${turn}`,
                    "run.updated",
                    { ...runningRun, status: "completed", completedAt: doneNow },
                    doneNow,
                  ),
                  providerThreadUpdatedEvent(
                    `e-pt-d-${threadIdx}-${turn}`,
                    { ...runningPt, status: "idle", updatedAt: doneNow },
                    doneNow,
                  ),
                ],
              });
            }
          }),
        { concurrency: "unbounded" },
      );

      // Final checkpoint so total includes checkpointing of remaining WAL
      const walBytesBeforeFinalCheckpoint = yield* fileSizeOrZero(`${dbPath}-wal`);
      yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
      const afterIo = yield* readProcIo;
      const elapsedMs = (yield* Clock.currentTimeMillis) - startedAtMs;

      const byType = yield* sql.unsafe<{
        event_type: string;
        cnt: number;
        payload_bytes: number;
      }>(
        `SELECT event_type, COUNT(*) AS cnt, SUM(LENGTH(CAST(payload_json AS BLOB))) AS payload_bytes
         FROM orchestration_events
         WHERE sequence > ${seedMaxSeq}
         GROUP BY event_type
         ORDER BY payload_bytes DESC`,
      );

      const dbBytes = yield* fileSizeOrZero(dbPath);
      return {
        shape: SHAPE,
        elapsedMs,
        rawProviderEvents,
        deliveredProviderEvents,
        logicalBytes,
        wcharDelta: afterIo.wchar - beforeIo.wchar,
        syscwDelta: afterIo.syscw - beforeIo.syscw,
        writeBytesDelta: afterIo.writeBytes - beforeIo.writeBytes,
        walBytesBeforeFinalCheckpoint,
        dbBytes,
        byType,
      };
    }).pipe(Effect.provide(makeLayers(dbPath)));

    const mib = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MiB`;
    return {
      ...result,
      logicalMiB: mib(result.logicalBytes),
      wcharMiB: mib(result.wcharDelta),
      writeAmp: Number((result.wcharDelta / result.logicalBytes).toFixed(2)),
      walBeforeFinalCheckpointMiB: mib(result.walBytesBeforeFinalCheckpoint),
      dbMiB: mib(result.dbBytes),
    };
  } finally {
    yield* fs.remove(tempDir, { recursive: true }).pipe(Effect.ignore);
  }
});

Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer))).then(
  (report) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  },
  (err) => {
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  },
);
