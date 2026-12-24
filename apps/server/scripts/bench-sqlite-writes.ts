// Repeatable SQLite write-amplification benchmark for orchestration-v2.
// Run from apps/server: node scripts/bench-sqlite-writes.ts

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import {
  makeDynamicToolItem,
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
  readonly rchar: number;
  readonly wchar: number;
  readonly syscr: number;
  readonly syscw: number;
  readonly readBytes: number;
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
    rchar: values.get("rchar") ?? 0,
    wchar: values.get("wchar") ?? 0,
    syscr: values.get("syscr") ?? 0,
    syscw: values.get("syscw") ?? 0,
    readBytes: values.get("read_bytes") ?? 0,
    writeBytes: values.get("write_bytes") ?? 0,
  } satisfies ProcIo;
});

const fileSizeOrZero = Effect.fn("BenchSqliteWrites.fileSizeOrZero")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(filePath).pipe(Effect.option);
  return info._tag === "Some" ? Number(info.value.size) : 0;
});

interface ReplayConfig {
  readonly seedThreads: number;
  readonly activeThreads: number;
  readonly turnsPerThread: number;
  readonly streamChunksPerTurn: number;
  readonly toolCallsPerTurn: number;
  readonly chunkChars: number;
}

const DEFAULT_CONFIG: ReplayConfig = {
  seedThreads: Number(process.env.BENCH_SEED_THREADS ?? 100),
  activeThreads: Number(process.env.BENCH_ACTIVE_THREADS ?? 10),
  turnsPerThread: Number(process.env.BENCH_TURNS_PER_THREAD ?? 6),
  streamChunksPerTurn: Number(process.env.BENCH_STREAM_CHUNKS ?? 40),
  toolCallsPerTurn: Number(process.env.BENCH_TOOL_CALLS ?? 4),
  chunkChars: Number(process.env.BENCH_CHUNK_CHARS ?? 120),
};

function makeChunkText(turnIndex: number, chunkIndex: number, chars: number): string {
  const prefix = `t${turnIndex}-c${chunkIndex}: `;
  const unit = "lorem ipsum dolor sit amet consectetur adipiscing elit ";
  let out = prefix;
  while (out.length < chars) out += unit;
  return out.slice(0, chars);
}

interface BuiltWorkload {
  readonly seedBatches: ReadonlyArray<ReadonlyArray<OrchestrationV2DomainEvent>>;
  readonly replaySteps: ReadonlyArray<ReadonlyArray<OrchestrationV2DomainEvent>>;
  readonly logicalStoredBytes: number;
  readonly totalEventCount: number;
}

function buildWorkload(config: ReplayConfig): BuiltWorkload {
  const baseTime = DateTime.makeUnsafe("2026-12-23T12:00:00.000Z");
  let tick = 0;
  const nextTime = () => DateTime.add(baseTime, { milliseconds: ++tick * 10 });
  const projectId = ProjectId.make("project-bench");

  const seedBatches: Array<Array<OrchestrationV2DomainEvent>> = [];
  for (let i = 0; i < config.seedThreads; i++) {
    const now = nextTime();
    const threadId = ThreadId.make(`seed-thread-${i}`);
    const providerThreadId = ProviderThreadId.make(`seed-pt-${i}`);
    const runId = RunId.make(`seed-run-${i}`);
    const userMsgId = MessageId.make(`seed-user-${i}`);
    const asstMsgId = MessageId.make(`seed-asst-${i}`);
    const nodeId = NodeId.make(`seed-node-${i}`);
    const itemId = TurnItemId.make(`seed-item-${i}`);
    const thread = makeThread(threadId, now, {
      projectId,
      activeProviderThreadId: providerThreadId,
    });
    const pt = makeProviderThread(threadId, providerThreadId, now);
    const run = makeRun(threadId, runId, now, {
      providerThreadId,
      userMessageId: userMsgId,
      rootNodeId: nodeId,
      status: "completed",
    });
    const userMsg = makeMessage(threadId, userMsgId, now, {
      role: "user",
      runId,
      text: `Seed prompt ${i}: inspect the workspace and summarize changes.`,
    });
    const asstMsg = makeMessage(threadId, asstMsgId, now, {
      role: "assistant",
      runId,
      nodeId,
      text: makeChunkText(i, 0, 1200),
      streaming: false,
    });
    const node = makeNode(threadId, nodeId, now, {
      runId,
      providerThreadId,
      status: "completed",
    });
    const item = makeTurnItem(threadId, itemId, now, {
      type: "assistant_message",
      messageId: asstMsgId,
      runId,
      nodeId,
      providerThreadId,
      ordinal: 1,
      status: "completed",
      text: asstMsg.text,
      streaming: false,
    });
    seedBatches.push([
      threadCreatedEvent(`seed-e-th-${i}`, thread),
      providerThreadUpdatedEvent(`seed-e-pt-${i}`, pt, now),
      runEvent(`seed-e-rc-${i}`, "run.created", run, now),
      messageUpdatedEvent(`seed-e-um-${i}`, userMsg, now),
      nodeUpdatedEvent(`seed-e-nd-${i}`, node, now),
      messageUpdatedEvent(`seed-e-am-${i}`, asstMsg, now),
      turnItemUpdatedEvent(`seed-e-ti-${i}`, item, now),
    ]);
  }

  const activeThreadIds: Array<ThreadId> = [];
  const activeProviderThreadIds: Array<ProviderThreadId> = [];
  for (let t = 0; t < config.activeThreads; t++) {
    const now = nextTime();
    const threadId = ThreadId.make(`active-thread-${t}`);
    const providerThreadId = ProviderThreadId.make(`active-pt-${t}`);
    activeThreadIds.push(threadId);
    activeProviderThreadIds.push(providerThreadId);
    const thread = makeThread(threadId, now, {
      projectId,
      activeProviderThreadId: providerThreadId,
    });
    const pt = makeProviderThread(threadId, providerThreadId, now);
    seedBatches.push([
      threadCreatedEvent(`active-e-th-${t}`, thread),
      providerThreadUpdatedEvent(`active-e-pt-${t}`, pt, now),
    ]);
  }

  const perThreadSteps: Array<Array<Array<OrchestrationV2DomainEvent>>> = Array.from(
    { length: config.activeThreads },
    () => [],
  );
  let logicalStoredBytes = 0;

  for (let t = 0; t < config.activeThreads; t++) {
    const threadId = activeThreadIds[t]!;
    const providerThreadId = activeProviderThreadIds[t]!;
    let ordinal = 0;
    for (let turn = 0; turn < config.turnsPerThread; turn++) {
      const startNow = nextTime();
      const runId = RunId.make(`run-${t}-${turn}`);
      const userMsgId = MessageId.make(`umsg-${t}-${turn}`);
      const rootNodeId = NodeId.make(`rnode-${t}-${turn}`);
      const asstMsgId = MessageId.make(`amsg-${t}-${turn}`);
      const asstItemId = TurnItemId.make(`aitem-${t}-${turn}`);

      const userPrompt = `Turn ${turn} on thread ${t}: analyze and update module ${turn}.`;
      logicalStoredBytes += Buffer.byteLength(userPrompt, "utf8");

      const runningRun = makeRun(threadId, runId, startNow, {
        ordinal: turn + 1,
        providerThreadId,
        userMessageId: userMsgId,
        rootNodeId,
        status: "running",
      });
      const userMsg = makeMessage(threadId, userMsgId, startNow, {
        role: "user",
        runId,
        text: userPrompt,
      });
      const runningPt = makeProviderThread(threadId, providerThreadId, startNow, {
        status: "active",
        lastRunOrdinal: turn + 1,
      });
      const rootNode = makeNode(threadId, rootNodeId, startNow, {
        runId,
        providerThreadId,
        status: "running",
      });
      perThreadSteps[t]!.push([
        runEvent(`e-rc-${t}-${turn}`, "run.created", runningRun, startNow),
        messageUpdatedEvent(`e-um-${t}-${turn}`, userMsg, startNow),
        providerThreadUpdatedEvent(`e-pt-run-${t}-${turn}`, runningPt, startNow),
        nodeUpdatedEvent(`e-rn-run-${t}-${turn}`, rootNode, startNow),
      ]);

      for (let tool = 0; tool < config.toolCallsPerTurn; tool++) {
        const toolStart = nextTime();
        const toolNodeId = NodeId.make(`tnode-${t}-${turn}-${tool}`);
        const toolItemId = TurnItemId.make(`titem-${t}-${turn}-${tool}`);
        const toolOrd = ++ordinal;
        const toolNodeRunning = makeNode(threadId, toolNodeId, toolStart, {
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "tool_call",
          status: "running",
          providerThreadId,
        });
        const toolItemRunning = makeDynamicToolItem(threadId, toolItemId, toolStart, {
          runId,
          nodeId: toolNodeId,
          providerThreadId,
          ordinal: toolOrd,
          status: "running",
          toolName: "read_file",
          input: { path: `src/module-${tool}.ts` },
          output: null,
        });
        perThreadSteps[t]!.push([
          nodeUpdatedEvent(`e-tn-s-${t}-${turn}-${tool}`, toolNodeRunning, toolStart),
          turnItemUpdatedEvent(`e-ti-s-${t}-${turn}-${tool}`, toolItemRunning, toolStart),
        ]);

        const toolEnd = nextTime();
        const toolOutput = makeChunkText(turn, tool, 800);
        logicalStoredBytes += Buffer.byteLength(toolOutput, "utf8");
        const toolNodeDone = {
          ...toolNodeRunning,
          status: "completed" as const,
          completedAt: toolEnd,
        };
        const toolItemDone = {
          ...toolItemRunning,
          status: "completed" as const,
          output: toolOutput,
          completedAt: toolEnd,
          updatedAt: toolEnd,
        };
        perThreadSteps[t]!.push([
          nodeUpdatedEvent(`e-tn-e-${t}-${turn}-${tool}`, toolNodeDone, toolEnd),
          turnItemUpdatedEvent(`e-ti-e-${t}-${turn}-${tool}`, toolItemDone, toolEnd),
        ]);
      }

      const asstOrd = ++ordinal;
      let accumulated = "";
      for (let c = 0; c < config.streamChunksPerTurn; c++) {
        const chunkNow = nextTime();
        const delta = makeChunkText(turn, c, config.chunkChars);
        accumulated += (c > 0 ? "\n" : "") + delta;
        const isFinal = c === config.streamChunksPerTurn - 1;
        const msg = makeMessage(threadId, asstMsgId, chunkNow, {
          role: "assistant",
          runId,
          nodeId: rootNodeId,
          text: accumulated,
          streaming: !isFinal,
        });
        const item = makeTurnItem(threadId, asstItemId, chunkNow, {
          type: "assistant_message",
          messageId: asstMsgId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          ordinal: asstOrd,
          status: isFinal ? "completed" : "running",
          text: accumulated,
          streaming: !isFinal,
          completedAt: isFinal ? chunkNow : null,
        });
        perThreadSteps[t]!.push([
          messageUpdatedEvent(`e-am-${t}-${turn}-${c}`, msg, chunkNow),
          turnItemUpdatedEvent(`e-ai-${t}-${turn}-${c}`, item, chunkNow),
        ]);
      }
      logicalStoredBytes += Buffer.byteLength(accumulated, "utf8");

      const doneNow = nextTime();
      perThreadSteps[t]!.push([
        nodeUpdatedEvent(
          `e-rn-done-${t}-${turn}`,
          { ...rootNode, status: "completed", completedAt: doneNow },
          doneNow,
        ),
        runEvent(
          `e-ru-done-${t}-${turn}`,
          "run.updated",
          { ...runningRun, status: "completed", completedAt: doneNow },
          doneNow,
        ),
        providerThreadUpdatedEvent(
          `e-pt-done-${t}-${turn}`,
          { ...runningPt, status: "idle", updatedAt: doneNow },
          doneNow,
        ),
      ]);
    }
  }

  const replaySteps: Array<Array<OrchestrationV2DomainEvent>> = [];
  const maxLen = Math.max(...perThreadSteps.map((s) => s.length));
  for (let i = 0; i < maxLen; i++) {
    for (let t = 0; t < config.activeThreads; t++) {
      const step = perThreadSteps[t]![i];
      if (step) replaySteps.push(step);
    }
  }
  const totalEventCount = replaySteps.reduce((sum, step) => sum + step.length, 0);
  return { seedBatches, replaySteps, logicalStoredBytes, totalEventCount };
}

const CHECKPOINT_MODE = process.env.BENCH_CHECKPOINT_MODE ?? "live";
const CHECKPOINT_EVERY_FRAMES = Number(process.env.BENCH_CHECKPOINT_EVERY_FRAMES ?? 0);

const makeFileLayers = (dbPath: string) => {
  const layerDatabase =
    CHECKPOINT_MODE === "none"
      ? SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(
            Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) =>
              NodeSqliteClient.layer({ ...config, writerWorker: false, readerWorker: false }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        )
      : SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
  const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  );
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerTurnItemPositions = TurnItemPositionStore.layer.pipe(
    Layer.provideMerge(layerDatabase),
  );
  const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const layerCommandReceiptStore = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    layerEventStore,
    layerProjectionStore,
    layerProjectStore,
    layerTurnItemPositions,
    layerEffectOutbox,
    layerCommandReceiptStore,
    ThreadViewers.layer,
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  return Layer.mergeAll(layerStores, layerEventSink);
};

const formatMiB = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bench-sqlite-" });
  const dbPath = path.join(tempDir, "statev2.sqlite");
  const workload = buildWorkload(DEFAULT_CONFIG);

  const result = yield* Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;

    for (const batch of workload.seedBatches) {
      yield* sink.write({ events: batch });
    }
    if (CHECKPOINT_MODE === "none") {
      yield* sql`PRAGMA wal_autocheckpoint = 0`;
    }
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
    yield* Effect.sleep("100 millis");

    const dbBytesBefore = yield* fileSizeOrZero(dbPath);
    const ioBefore = yield* readProcIo;
    const startedAt = performance.now();
    let peakWalBytes = 0;

    for (let i = 0; i < workload.replaySteps.length; i++) {
      yield* sink.write({ events: workload.replaySteps[i]! });
      if (CHECKPOINT_MODE === "none" && CHECKPOINT_EVERY_FRAMES > 0 && (i & 7) === 7) {
        const [state] = yield* sql<{ readonly log: number }>`PRAGMA wal_checkpoint(NOOP)`;
        if ((state?.log ?? 0) >= CHECKPOINT_EVERY_FRAMES) {
          yield* sql`PRAGMA wal_checkpoint(PASSIVE)`;
        }
      }
      if ((i & 63) === 0) {
        const wal = yield* fileSizeOrZero(`${dbPath}-wal`);
        if (wal > peakWalBytes) peakWalBytes = wal;
      }
    }

    const ioAfterReplay = yield* readProcIo;
    const replayElapsedMs = performance.now() - startedAt;
    const walBytesAfterReplay = yield* fileSizeOrZero(`${dbPath}-wal`);
    if (walBytesAfterReplay > peakWalBytes) peakWalBytes = walBytesAfterReplay;

    yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
    const ioAfterCheckpoint = yield* readProcIo;
    const totalElapsedMs = performance.now() - startedAt;
    const dbBytesAfter = yield* fileSizeOrZero(dbPath);

    return {
      dbBytesBefore,
      dbBytesAfter,
      peakWalBytes,
      walBytesAfterReplay,
      replayElapsedMs,
      totalElapsedMs,
      wcharReplay: ioAfterReplay.wchar - ioBefore.wchar,
      wcharTotal: ioAfterCheckpoint.wchar - ioBefore.wchar,
      wcharFinalCheckpoint: ioAfterCheckpoint.wchar - ioAfterReplay.wchar,
      syscwTotal: ioAfterCheckpoint.syscw - ioBefore.syscw,
      writeBytesTotal: ioAfterCheckpoint.writeBytes - ioBefore.writeBytes,
    };
  }).pipe(Effect.provide(makeFileLayers(dbPath)));

  const ampReplay = result.wcharReplay / workload.logicalStoredBytes;
  const ampTotal = result.wcharTotal / workload.logicalStoredBytes;
  const dbGrowth = result.dbBytesAfter - result.dbBytesBefore;

  return {
    config: DEFAULT_CONFIG,
    events: workload.totalEventCount,
    transactions: workload.replaySteps.length,
    logicalStoredBytes: workload.logicalStoredBytes,
    logicalStoredMiB: formatMiB(workload.logicalStoredBytes),
    dbBeforeMiB: formatMiB(result.dbBytesBefore),
    dbAfterMiB: formatMiB(result.dbBytesAfter),
    dbGrowthMiB: formatMiB(dbGrowth),
    peakWalMiB: formatMiB(result.peakWalBytes),
    walAfterReplayMiB: formatMiB(result.walBytesAfterReplay),
    sqliteWcharReplayBytes: result.wcharReplay,
    sqliteWcharReplayMiB: formatMiB(result.wcharReplay),
    sqliteWcharFinalCheckpointMiB: formatMiB(result.wcharFinalCheckpoint),
    sqliteWcharTotalBytes: result.wcharTotal,
    sqliteWcharTotalMiB: formatMiB(result.wcharTotal),
    sqliteWriteSyscalls: result.syscwTotal,
    storageWriteBytesMiB: formatMiB(result.writeBytesTotal),
    writeAmpReplay: Number(ampReplay.toFixed(1)),
    writeAmpTotal: Number(ampTotal.toFixed(1)),
    replayElapsedMs: Math.round(result.replayElapsedMs),
    totalElapsedMs: Math.round(result.totalElapsedMs),
  };
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

Effect.runPromise(program).then(
  (summary) => {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  },
  (err: unknown) => {
    process.stderr.write(`${String(err)}\n`);
    process.exitCode = 1;
  },
);
