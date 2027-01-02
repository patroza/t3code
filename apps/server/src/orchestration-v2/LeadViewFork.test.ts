import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makeRun,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { newestRecord } from "../persistence/leadRecordsFork.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const databaseLayer = SqlitePersistence.layerMemory;
const harnessLayer = ProviderReplayHarness.layerWithRegistry(
  { name: "lead-view" },
  ProviderAdapterRegistry.layerFromAdapters([]),
  { databaseLayer, runEffectWorker: false },
);
const layer = Layer.mergeAll(
  ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harnessLayer,
        CommandReceiptStore.layerFromApplicationReceipts.pipe(
          Layer.provide(OrchestrationCommandReceipts.layer),
        ),
        ServerSettings.layerTest({}),
      ),
    ),
  ),
  harnessLayer,
  OrchestrationEventStore.layer,
).pipe(
  Layer.provideMerge(databaseLayer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a lead's small view resumes on its own and never passes for the whole thread", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { eventLogId } = yield* OrchestrationEventStore.OrchestrationEventStore;
    let commands = 0;
    const commandId = () => CommandId.make(`command-${(commands += 1)}`);
    const lead = ThreadId.make("lead");
    const normal = ThreadId.make("normal");
    for (const threadId of [lead, normal]) {
      yield* threads.dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId,
        projectId: ProjectId.make("project"),
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    yield* threads.dispatch({
      type: "thread.tag.set",
      commandId: commandId(),
      threadId: lead,
      tag: LEAD_THREAD_TAG,
      tagged: true,
    });

    const open = Effect.fnUntraced(function* (
      threadId: ThreadId,
      leadView: boolean,
      cursor?: { readonly afterSequence: number; readonly eventLogId: string },
    ) {
      const items = yield* Stream.unwrap(
        subscribeOrchestrationV2Thread({
          threadId,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          ...(leadView ? { leadView } : {}),
          ...cursor,
        }),
      ).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
      );
      const marker = items.at(-1);
      return {
        loaded: items[0]?.kind === "snapshot" ? "whole" : `${items.length - 1} updates`,
        // Absent when the client's own id still holds.
        id: (marker?.kind === "synchronized" ? marker.eventLogId : undefined) ?? cursor?.eventLogId,
      };
    });

    assert.deepEqual(yield* open(normal, true), { loaded: "whole", id: eventLogId });
    assert.deepEqual(yield* open(lead, false), { loaded: "whole", id: eventLogId });
    const small = yield* open(lead, true);
    assert.deepEqual(small, { loaded: "whole", id: `lead:${eventLogId}` });

    const afterSequence = yield* threads.getThreadEventSequence(lead);
    const missed = 300;
    for (let index = 0; index < missed; index += 1) {
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: commandId(),
        threadId: lead,
        title: `Title ${index}`,
      });
    }
    // Far more than upstream's limit, and still a catch-up.
    assert.deepEqual(yield* open(lead, true, { afterSequence, eventLogId: small.id! }), {
      loaded: `${missed} updates`,
      id: `lead:${eventLogId}`,
    });
    // The user asks for the lead's own work, or an older app opens the saved copy.
    assert.deepEqual(yield* open(lead, false, { afterSequence, eventLogId: small.id! }), {
      loaded: "whole",
      id: eventLogId,
    });
    const now = yield* threads.getThreadEventSequence(lead);
    assert.deepEqual(yield* open(lead, false, { afterSequence: now, eventLogId: small.id! }), {
      loaded: "whole",
      id: eventLogId,
    });
    // A whole copy that goes on as the small view counts as one from then on.
    assert.deepEqual(yield* open(lead, true, { afterSequence, eventLogId }), {
      loaded: `${missed} updates`,
      id: `lead:${eventLogId}`,
    });

    // Only the newest record repeats the pull requests, and nothing else is missing or moved.
    for (const number of [1, 2]) {
      yield* threads.dispatch({
        type: "thread.pull-request.link",
        commandId: commandId(),
        threadId: lead,
        host: "github.com",
        repository: "acme/shop",
        number,
        url: `https://github.com/acme/shop/pull/${number}`,
        source: "manual",
      });
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: commandId(),
        threadId: lead,
        title: `After ${number}`,
      });
    }
    const before = yield* threads.getThreadEventSequence(lead);
    const { readAgentEvents } = yield* OrchestrationEventStore.OrchestrationEventStore;
    const range = { threadId: lead, afterSequence, throughSequence: before };
    const newest = yield* newestRecord(yield* SqlClient.SqlClient, range);
    const read = (leanRecordsBefore?: number) =>
      readAgentEvents({ ...range, leanRecordsBefore }).pipe(
        Stream.map(({ sequence, event }) => {
          const { pullRequests, ...payload } = event.payload as Record<string, unknown>;
          return { sequence, type: event.type, payload, pullRequests };
        }),
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
      );
    const whole = yield* read();
    const lean = yield* read(newest);
    assert.deepEqual(
      lean.map((event) => ({ ...event, pullRequests: null })),
      whole.map((event) => ({ ...event, pullRequests: null })),
    );
    const isRecord = ({ type }: { readonly type: string }) => type === "thread.metadata-updated";
    assert.deepEqual(lean.findLast(isRecord), whole.findLast(isRecord));
    assert.lengthOf(whole.findLast(isRecord)?.pullRequests as ReadonlyArray<unknown>, 2);
    assert.lengthOf(
      lean.filter((event) => isRecord(event) && event.pullRequests !== undefined),
      1,
    );

    vi.stubEnv("T3CODE_FEATURE_FLAGS", "lead_small_view=false");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepEqual(yield* open(lead, true, { afterSequence: now, eventLogId: small.id! }), {
      loaded: "whole",
      id: eventLogId,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "falls back to a lean snapshot when evicted lead updates include buffered provider progress, and continues live updates",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const { eventLogId } = yield* OrchestrationEventStore.OrchestrationEventStore;
      let commands = 0;
      const commandId = () => CommandId.make(`cmd-progress-${(commands += 1)}`);
      const lead = ThreadId.make("lead-progress");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId: lead,
        projectId: ProjectId.make("project"),
        title: "Lead",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.tag.set",
        commandId: commandId(),
        threadId: lead,
        tag: LEAD_THREAD_TAG,
        tagged: true,
      });

      const initialItems = yield* Stream.unwrap(
        subscribeOrchestrationV2Thread({
          threadId: lead,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          leadView: true,
        }),
      ).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
      );
      const initialMarker = initialItems.at(-1);
      const leadLogId =
        initialMarker?.kind === "synchronized" ? initialMarker.eventLogId : undefined;
      assert.equal(leadLogId, `lead:${eventLogId}`);
      const afterSequence = yield* threads.getThreadEventSequence(lead);

      // Emit real buffered provider progress (written to ProgressBuffer/projections, not orchestration_events).
      const now = yield* DateTime.now;
      const rootNodeId = NodeId.make("root:lead-progress");
      const attemptId = RunAttemptId.make("attempt:lead-progress");
      const run = makeRun(lead, RunId.make("run:lead-progress"), now, {
        status: "running",
        rootNodeId,
        activeAttemptId: attemptId,
      });
      yield* sink.write({
        events: [
          runEvent("run-progress", "run.created", run),
          {
            id: EventId.make("attempt-progress"),
            threadId: lead,
            runId: run.id,
            nodeId: rootNodeId,
            type: "run-attempt.created",
            payload: {
              id: attemptId,
              runId: run.id,
              rootNodeId,
              attemptOrdinal: 1,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              providerThreadId: ProviderThreadId.make("provider-thread:lead-progress"),
              providerTurnId: null,
              reason: "initial",
              status: "running",
              startedAt: now,
              completedAt: null,
            },
            occurredAt: now,
          },
        ],
      });
      const toolNode = makeNode(lead, NodeId.make("node:lead-progress"), now, {
        runId: run.id,
        kind: "tool_call",
        parentNodeId: rootNodeId,
        rootNodeId,
      });
      const toolItem = makeDynamicToolItem(lead, TurnItemId.make("item:lead-progress"), now, {
        runId: run.id,
        nodeId: toolNode.id,
        status: "running",
        output: "secret tool output stripped in lead view",
      });
      const assistantMessage = makeMessage(lead, MessageId.make("msg:lead-progress"), now, {
        runId: run.id,
        role: "assistant",
        text: "Visible after eviction",
        streaming: true,
      });
      yield* sink.write({
        events: [
          nodeUpdatedEvent("node-progress", toolNode),
          turnItemUpdatedEvent("item-progress", toolItem),
          messageUpdatedEvent("msg-progress", assistantMessage),
        ],
      });

      // Interleave >256 durable metadata updates so provider progress is evicted from RecentEvents.
      for (let index = 0; index < 260; index += 1) {
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: commandId(),
          threadId: lead,
          title: `Metadata ${index}`,
        });
      }
      const latestSequence = yield* threads.getThreadEventSequence(lead);

      // Reconnect from before provider progress and verify lean snapshot recovery + subsequent live update.
      const synchronized = yield* Deferred.make<void>();
      const stream = yield* subscribeOrchestrationV2Thread({
        threadId: lead,
        requestCompletionMarker: true,
        acceptBoundedSnapshot: true,
        leadView: true,
        afterSequence,
        eventLogId: leadLogId!,
      });
      const fiber = yield* stream.pipe(
        Stream.tap((item) =>
          item.kind === "synchronized" ? Deferred.succeed(synchronized, undefined) : Effect.void,
        ),
        Stream.takeUntil(
          (item) =>
            item.kind === "event" &&
            item.event.type === "thread.metadata-updated" &&
            item.event.payload.title === "Live after recovery",
        ),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
        Effect.forkChild,
      );
      yield* Deferred.await(synchronized);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: commandId(),
        threadId: lead,
        title: "Live after recovery",
      });
      const received = yield* Fiber.join(fiber);

      const snapshot = received[0];
      assert.equal(snapshot?.kind, "snapshot");
      if (snapshot?.kind !== "snapshot") return;
      assert.isAtLeast(snapshot.snapshotSequence, latestSequence);
      assert.equal(
        snapshot.projection.messages.find((m) => m.id === assistantMessage.id)?.text,
        "Visible after eviction",
      );
      // Lean lead filtering still strips hidden tool item bodies on snapshot recovery.
      const recoveredTool = snapshot.projection.turnItems.find((item) => item.id === toolItem.id);
      assert.isDefined(recoveredTool);
      assert.equal(recoveredTool?.type, "dynamic_tool");
      if (recoveredTool?.type === "dynamic_tool") {
        assert.isUndefined(recoveredTool.output);
        assert.isTrue(recoveredTool.outputOmitted);
      }
      assert.isTrue(
        received.some(
          (item) =>
            item.kind === "event" &&
            item.event.type === "thread.metadata-updated" &&
            item.event.payload.title === "Live after recovery",
        ),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "falls back to a snapshot when recent.rejectedThrough advances during evicted lead replay",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      let commands = 0;
      const commandId = () => CommandId.make(`cmd-race-${(commands += 1)}`);
      const lead = ThreadId.make("lead-race");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId: lead,
        projectId: ProjectId.make("project"),
        title: "Lead Race",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.tag.set",
        commandId: commandId(),
        threadId: lead,
        tag: LEAD_THREAD_TAG,
        tagged: true,
      });
      const afterSequence = yield* threads.getThreadEventSequence(lead);
      for (let index = 0; index < 260; index += 1) {
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: commandId(),
          threadId: lead,
          title: `Race ${index}`,
        });
      }

      // Deterministically simulate recent.invalidate(lead) racing during replayEvicted's SQLite read.
      const originalRead = store.readAgentEvents;
      let invalidated = false;
      const racingStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        readAgentEvents: (input) => {
          if (!invalidated) {
            invalidated = true;
            store.recent.invalidate(lead);
          }
          return originalRead(input);
        },
      };
      const items = yield* Stream.unwrap(
        subscribeOrchestrationV2Thread({
          threadId: lead,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          leadView: true,
          afterSequence,
          eventLogId: `lead:${store.eventLogId}`,
        }).pipe(
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, racingStore),
        ),
      ).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
      );
      assert.isTrue(invalidated);
      assert.equal(items[0]?.kind, "snapshot");
    }).pipe(Effect.provide(layer)),
);
