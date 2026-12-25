import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for remote completion race test"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayer = (
  wrapProjectionStore: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "remote-complete-run-race" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        wrapProjectionStore,
      },
    ),
  );

it.effect(
  "delegated_task.remote.complete does not overwrite a parent run that finalized after the plan read",
  () => {
    const quiescence = Quiescence.makeController();
    const parentRead = Deferred.makeUnsafe<void>();
    const releaseRead = Deferred.makeUnsafe<void>();
    const threadId = ThreadId.make("thread:remote-complete-run-race");
    let parentRunId: RunId | undefined;
    let intercepting = false;

    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (id, fields, filter) =>
        store
          .getThreadRecords(id, fields, filter)
          .pipe(
            Effect.tap(() =>
              intercepting &&
              parentRunId !== undefined &&
              fields.length === 1 &&
              fields[0] === "runs" &&
              filter?.runIds?.includes(parentRunId)
                ? Deferred.succeed(parentRead, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRead)),
                  )
                : Effect.void,
            ),
          ),
    })).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)));

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const completedAt = DateTime.add(now, { seconds: 5 });
      const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const user = { createdBy: "user", creationSource: "web" } as const;
      const message = { type: "message.dispatch", threadId, attachments: [] } as const;
      const runFor = (messageId: MessageId) =>
        projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)!));

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:remote-complete-run-race"),
        threadId,
        projectId: ProjectId.make("project:remote-complete-run-race"),
        title: "Parent",
        modelSelection,
        branch: null,
        worktreePath: null,
        ...modes,
        ...user,
      });

      const parentMessageId = MessageId.make("message:remote-complete-run-race:parent");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:remote-complete-run-race:parent"),
        messageId: parentMessageId,
        text: "Start remote work",
        dispatchMode: { type: "start_immediately" },
      });
      const parent = yield* runFor(parentMessageId);
      parentRunId = parent.id;

      // Put the parent run in running state so delegated_task.remote.request attaches to it.
      const { delegatedCompletion: _, ...parentLifecycle } = parent;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:remote-complete-run-race:running"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: now,
            payload: { ...parentLifecycle, status: "running", startedAt: now },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("remote-request:remote-complete-run-race"),
        parentThreadId: threadId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        task: "Remote follow-up",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: {
          environmentId: EnvironmentId.make("env:remote-peer"),
          threadId: ThreadId.make("thread:remote-child"),
          label: "remote-peer",
        },
        completionWake: "always",
      });

      const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"]);
      const task = subagents[0]!;

      // Pause delegated_task.remote.complete right after readDelegatedCompletionPlanRecords reads the running parent.
      intercepting = true;
      const remoteComplete = yield* orchestrator
        .dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("remote-complete:remote-complete-run-race"),
          parentThreadId: threadId,
          taskId: task.id,
          status: "completed",
          result: "Remote task finished",
          stoppedThere: "ran-out",
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(parentRead);
      intercepting = false;

      // Finalize the parent run while delegated_task.remote.complete holds its stale running snapshot.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:remote-complete-run-race:completed"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: completedAt,
            payload: { ...parentLifecycle, status: "completed", startedAt: now, completedAt },
          },
        ],
      });

      yield* Deferred.succeed(releaseRead, undefined);
      yield* Fiber.join(remoteComplete);
      yield* quiescence.awaitIdle;

      const settled = yield* runFor(parentMessageId);
      assert.equal(settled.status, "completed");
      assert.deepEqual(settled.completedAt, completedAt);
      assert.equal(settled.delegatedCompletion?.disposition, "open");
      assert.deepEqual(settled.delegatedCompletion?.delivery?.taskIds, [task.id]);

      // Because the parent run stayed completed, the delegated-completion wake run starts
      // immediately (not queued behind a resurrected parent run).
      const wakeMessageId = settled.delegatedCompletion?.delivery?.messageId;
      assert.isDefined(wakeMessageId);
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      const wakeRun = runs.find((run) => run.userMessageId === wakeMessageId);
      assert.isDefined(wakeRun);
      assert.notEqual(wakeRun?.status, "queued");
    }).pipe(Effect.provide(layer));
  },
);
