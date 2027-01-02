// Child-process worker for SqliteCrashRecoveryFork.test.ts.
// Writes committed messages, an approval, a finished answer, and streamed chunks until SIGKILL.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProgressBuffer from "../src/orchestration-v2/ProgressBuffer.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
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

const mode = process.argv[2] ?? "stream";
const dbPath = process.argv[3];
if (!dbPath) {
  process.stderr.write("Usage: node scripts/crash-test-worker.ts <stream|wal64m> <dbPath>\n");
  process.exit(2);
}

const makeFileLayers = (path: string) => {
  const layerDatabase = SqlitePersistence.layerFromPath(path).pipe(
    Layer.provide(NodeServices.layer),
  );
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

const runStreamMode = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.makeUnsafe("2026-12-23T12:00:00.000Z");
  const projectId = ProjectId.make("project-crash");
  const threadId = ThreadId.make("thread-crash");
  const providerThreadId = ProviderThreadId.make("pt-crash");
  const run1Id = RunId.make("run-crash-1");
  const run2Id = RunId.make("run-crash-2");
  const userMsg1Id = MessageId.make("msg-user-1");
  const finishedMsgId = MessageId.make("msg-asst-finished");
  const streamingMsgId = MessageId.make("msg-asst-streaming");
  const approvalNodeId = NodeId.make("node-approval");
  const approvalRequestId = RuntimeRequestId.make("req-approval-1");

  const thread = makeThread(threadId, now, {
    projectId,
    activeProviderThreadId: providerThreadId,
  });
  const pt = makeProviderThread(threadId, providerThreadId, now, { status: "active" });
  const run1 = makeRun(threadId, run1Id, now, {
    ordinal: 1,
    providerThreadId,
    userMessageId: userMsg1Id,
    status: "completed",
  });
  const userMsg = makeMessage(threadId, userMsg1Id, now, {
    role: "user",
    runId: run1Id,
    text: "Please approve and answer.",
  });
  const approvalNode = makeNode(threadId, approvalNodeId, now, {
    runId: run1Id,
    kind: "approval_request",
    status: "completed",
    providerThreadId,
    providerTurnId: ProviderTurnId.make("pturn-1"),
    runtimeRequestId: approvalRequestId,
  });
  const finishedMsg = makeMessage(threadId, finishedMsgId, now, {
    role: "assistant",
    runId: run1Id,
    text: "Finished answer before crash.",
    streaming: false,
  });

  yield* sink.write({
    events: [
      threadCreatedEvent("e-thread", thread),
      providerThreadUpdatedEvent("e-pt", pt, now),
      runEvent("e-run1", "run.created", run1, now),
      messageUpdatedEvent("e-user1", userMsg, now),
      {
        id: EventId.make("e-approval"),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: approvalRequestId,
          nodeId: approvalNodeId,
          providerTurnId: ProviderTurnId.make("pturn-1"),
          nativeRequestRef: null,
          kind: "command",
          status: "resolved",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("psess-1"),
          },
          createdAt: now,
          resolvedAt: now,
        },
      },
      nodeUpdatedEvent("e-approval-node", approvalNode, now),
      messageUpdatedEvent("e-finished", finishedMsg, now),
    ],
  });

  const run2 = makeRun(threadId, run2Id, now, {
    ordinal: 2,
    providerThreadId,
    userMessageId: MessageId.make("msg-user-2"),
    status: "running",
  });
  yield* sink.write({
    events: [runEvent("e-run2", "run.created", run2, now)],
  });

  let text = "";
  const streamItemId = TurnItemId.make("item-asst-streaming");
  for (let chunk = 1; chunk <= 500; chunk++) {
    const chunkTime = DateTime.add(now, { milliseconds: chunk * 20 });
    text += (chunk > 1 ? " " : "") + `chunk-${chunk}`;
    const streamingMsg = makeMessage(threadId, streamingMsgId, chunkTime, {
      role: "assistant",
      runId: run2Id,
      text,
      streaming: true,
    });
    const streamingItem = makeTurnItem(threadId, streamItemId, chunkTime, {
      type: "assistant_message",
      messageId: streamingMsgId,
      runId: run2Id,
      providerThreadId,
      ordinal: 1,
      status: "running",
      text,
      streaming: true,
      completedAt: null,
    });
    yield* sink.write({
      events: [
        messageUpdatedEvent(`e-stream-m-${chunk}`, streamingMsg, chunkTime),
        turnItemUpdatedEvent(`e-stream-i-${chunk}`, streamingItem, chunkTime),
      ],
    });
    if (chunk === 20) {
      // Deterministic real ProgressBuffer flush boundary under the default 10s window.
      yield* ProgressBuffer.flush(sql, threadId);
      process.stdout.write(`FLUSHED:${chunk}\n`);
    }
    process.stdout.write(`CHUNK:${chunk}\n`);
  }
  yield* Effect.sleep("10 seconds");
});

const runWal64mMode = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS wal_crash_blobs (id INTEGER PRIMARY KEY, data BLOB NOT NULL)`;
  const payload = new Uint8Array(64 * 1024).fill(0x5a);
  const targetRows = 900;
  for (let i = 1; i <= targetRows; i++) {
    yield* sql`INSERT INTO wal_crash_blobs (id, data) VALUES (${i}, ${payload})`;
  }
  process.stdout.write(`WAL_READY:${targetRows}\n`);
  yield* Effect.sleep("30 seconds");
});

const layers = makeFileLayers(dbPath);
const program =
  mode === "wal64m"
    ? runWal64mMode.pipe(Effect.provide(layers))
    : runStreamMode.pipe(Effect.provide(layers));

Effect.runPromise(program).catch((err: unknown) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
