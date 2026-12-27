import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";

import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "test-model" };
const threadId = ThreadId.make("thread-idle");
const providerSessionId = ProviderSessionId.make("session-idle");
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});
const prepared = { nativeThreadId: "copy", sourceNativeThreadId: "source", cutPoint: "cut" };

const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);
const layerSink = EventSink.layer.pipe(
  Layer.provide(Layer.merge(layerStores, SqlitePersistence.layerMemory)),
);
const layerMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        HttpServer.HttpServer,
        HttpServer.HttpServer.of({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
          serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
        }),
      ),
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-idle")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
  ),
);

const layerManager = (
  runtime: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>,
  listening: boolean,
) => {
  const unused = () => Effect.die("unused");
  const adapter = ProviderAdapter.ProviderAdapter.of({
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () =>
      Effect.map(DateTime.now, (now) => ({
        instanceId: modelSelection.instanceId,
        driver,
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: ClaudeProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        backgroundTasksEndWithProcess: true,
        ensureThread: unused,
        resumeThread: unused,
        startTurn: unused,
        resumeTurn: unused,
        steerTurn: unused,
        interruptTurn: unused,
        respondToRuntimeRequest: unused,
        readThreadSnapshot: unused,
        rollbackThread: unused,
        forkThread: unused,
        ...runtime,
      })),
  });
  const layerShared = Layer.mergeAll(
    layerStores,
    layerSink,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    AgentPullRequestEnds.layer,
    ProviderInstallationGate.layer,
    McpProviderSessions.layer,
    layerMcpRegistry,
    ProviderAdapterRegistry.layerSingle(adapter),
    PortScanner.layerTestWith({
      hasAgentServerForThreads: (threads) => Effect.succeed(listening && threads.has(threadId)),
    }),
    CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerSink, layerStores))),
    ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProviderInstanceRegistry.layerEmpty,
          layerSink,
          IdAllocator.layer,
          layerStores,
          ThreadCommandExecutor.layer,
        ).pipe(Layer.provideMerge(layerRealGit)),
      ),
    ),
  );
  return ProviderSessionManager.layer.pipe(
    Layer.provideMerge(layerShared),
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
};

const openThread = Effect.fnUntraced(function* (settled: boolean) {
  const eventSink = yield* EventSink.EventSinkV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const now = yield* DateTime.now;
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project-idle"),
    title: "Idle",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: settled ? "settled" : null,
    settledAt: settled ? now : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make("event-thread-idle"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  const runtime = yield* manager.open({
    threadId,
    providerSessionId,
    modelSelection,
    runtimePolicy,
  });
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-idle"),
    driver,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: "source", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  return { manager, runtime, providerThread };
});

const compaction = {
  prepareCompaction: () => Effect.succeed(prepared),
  applyPreparedCompaction: () => Effect.succeed(null),
  discardPreparedCompaction: () => Effect.void,
  keepPreparedCompaction: () => Effect.undefined,
};

it.effect.each<{
  readonly name: string;
  readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  readonly prepares?: boolean;
  readonly listening?: boolean;
  readonly settled?: boolean;
  readonly live: boolean;
}>([
  {
    name: "closes a session whose finished compaction is kept",
    runtime: compaction,
    prepares: true,
    live: false,
  },
  {
    name: "keeps a session that still works, compaction or not",
    runtime: { ...compaction, hasPendingBackgroundWork: Effect.succeed(true) },
    prepares: true,
    live: true,
  },
  { name: "keeps the dev server of an open thread", listening: true, live: true },
  {
    name: "closes the dev server a settled thread left behind",
    listening: true,
    settled: true,
    live: false,
  },
])("two idle minutes $name", ({ runtime = {}, prepares, listening, settled, live }) =>
  Effect.gen(function* () {
    const h = yield* openThread(settled === true);
    if (prepares) {
      yield* Effect.scoped(
        h.runtime.prepareCompaction!({ providerThread: h.providerThread, modelSelection }),
      );
    }
    yield* TestClock.adjust("119 seconds");
    assert.isTrue(yield* h.manager.isLive(providerSessionId));
    yield* TestClock.adjust("1 second");
    assert.equal(yield* h.manager.isLive(providerSessionId), live);
    // Work and servers in use have no limit, however long they take.
    yield* TestClock.adjust("5 hours");
    assert.equal(yield* h.manager.isLive(providerSessionId), live);
  }).pipe(Effect.provide(layerManager(runtime, listening === true))),
);
