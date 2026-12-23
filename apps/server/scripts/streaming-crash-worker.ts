// Child-process worker for StreamingTextPersistenceFork.test.ts.
// Commits a user message, approval, tool result, and finished answer, then streams chunks
// every 25 ms with 200 ms batched delta persistence until killed with SIGKILL.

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
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as StreamingTextPersistenceFork from "../src/orchestration-v2/StreamingTextPersistenceFork.ts";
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

const dbPath = process.argv[2];
const flushMs = Number(process.argv[3] ?? 200);
if (!dbPath) {
  process.stderr.write("Usage: node scripts/streaming-crash-worker.ts <dbPath> [flushMs]\n");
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
    StreamingTextPersistenceFork.layerLive(flushMs),
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  return Layer.mergeAll(layerStores, layerEventSink);
};

const program = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-12-23T12:00:00.000Z");
  const projectId = ProjectId.make("project-stream-crash");
  const threadId = ThreadId.make("thread-stream-crash");
  const providerThreadId = ProviderThreadId.make("pt-stream-crash");
  const run1Id = RunId.make("run-stream-crash-1");
  const run2Id = RunId.make("run-stream-crash-2");
  const userMsgId = MessageId.make("msg-user-1");
  const finishedMsgId = MessageId.make("msg-asst-finished");
  const streamingMsgId = MessageId.make("msg-asst-streaming");
  const approvalNodeId = NodeId.make("node-approval");
  const approvalRequestId = RuntimeRequestId.make("req-approval-1");
  const toolNodeId = NodeId.make("node-tool-1");
  const toolItemId = TurnItemId.make("item-tool-1");

  const thread = makeThread(threadId, now, {
    projectId,
    activeProviderThreadId: providerThreadId,
  });
  const pt = makeProviderThread(threadId, providerThreadId, now, { status: "active" });
  const run1 = makeRun(threadId, run1Id, now, {
    ordinal: 1,
    providerThreadId,
    userMessageId: userMsgId,
    status: "completed",
  });
  const userMsg = makeMessage(threadId, userMsgId, now, {
    role: "user",
    runId: run1Id,
    text: "Run tool and answer.",
  });
  const approvalNode = makeNode(threadId, approvalNodeId, now, {
    runId: run1Id,
    kind: "approval_request",
    status: "completed",
    providerThreadId,
    providerTurnId: ProviderTurnId.make("pturn-1"),
    runtimeRequestId: approvalRequestId,
  });
  const toolNode = makeNode(threadId, toolNodeId, now, {
    runId: run1Id,
    kind: "tool_call",
    status: "completed",
    providerThreadId,
  });
  const toolItem = makeDynamicToolItem(threadId, toolItemId, now, {
    runId: run1Id,
    nodeId: toolNodeId,
    providerThreadId,
    ordinal: 1,
    status: "completed",
    toolName: "read_file",
    input: { path: "README.md" },
    output: "tool-result-ok",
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
      nodeUpdatedEvent("e-tool-node", toolNode, now),
      turnItemUpdatedEvent("e-tool-item", toolItem, now),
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
  for (let chunk = 1; chunk <= 200; chunk++) {
    const chunkTime = DateTime.add(now, { milliseconds: chunk * 25 });
    text += (chunk > 1 ? " " : "") + `[c${chunk}]`;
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
      ordinal: 2,
      status: "running",
      text,
      streaming: true,
      completedAt: null,
    });
    yield* sink.write({
      events: [
        messageUpdatedEvent(`e-sm-${chunk}`, streamingMsg, chunkTime),
        turnItemUpdatedEvent(`e-si-${chunk}`, streamingItem, chunkTime),
      ],
    });
    process.stdout.write(`CHUNK:${chunk}\n`);
    yield* Effect.sleep("25 millis");
  }
  yield* Effect.sleep("10 seconds");
}).pipe(Effect.provide(makeFileLayers(dbPath)));

Effect.runPromise(program).catch((err: unknown) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
