import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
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
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

const parentThreadId = ThreadId.make("thread:wake-reads");
const EARLIER_JOBS = 40;

it.effect("a finished child does not read every run that ever gave it a job", () => {
  let parentReads = 0;
  const database = SqlitePersistence.layerMemory;
  const layer = Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "wake-reads" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: database,
        runEffectWorker: false,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (id, fields, filter) => {
            if (id === parentThreadId) parentReads += 1;
            return store.getThreadRecords(id, fields, filter);
          },
        }),
      },
    ),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:wake-reads"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:wake-reads"),
      title: "Lead",
      modelSelection,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...modes,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:wake-reads"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:wake-reads"),
      text: "Give out a job",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const { runs } = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
    const parentRun = { ...runs[0]!, status: "running" as const, startedAt: now };
    const runUpdated = (run: typeof parentRun) => ({
      id: EventId.make(`event:${run.id}`),
      type: "run.updated" as const,
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: run,
    });
    yield* eventSink.write({ events: [runUpdated(parentRun)] });
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:wake-reads"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      completionWake: "always",
      modelSelection,
      createdBy: "agent",
      creationSource: "mcp",
      ...modes,
    });
    const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]!;
    const childThreadId = task.childThreadId!;
    for (let index = 1; index <= EARLIER_JOBS; index += 1) {
      const runId = RunId.make(`run:wake-reads:${index}`);
      yield* eventSink.write({
        events: [
          runUpdated({
            ...parentRun,
            id: runId,
            ordinal: parentRun.ordinal + index,
            status: "completed" as never,
            delegatedCompletion: undefined as never,
          }),
          {
            id: EventId.make(`event:wake-reads:job:${index}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId,
            occurredAt: now,
            payload: {
              ...task,
              id: NodeId.make(`node:wake-reads:${index}`),
              runId,
              status: "completed",
              result: "Done",
              completedAt: now,
            },
          },
        ],
      });
    }
    const child = yield* projections.getThreadRecords(childThreadId, ["runs"]);
    // The run listener skips reconcile commands, so the recovery below finishes the task.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:wake-reads"),
      events: [
        {
          id: EventId.make("event:wake-reads:child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: child.runs[0]!.id,
          occurredAt: now,
          payload: { ...child.runs[0]!, status: "completed", completedAt: now },
        },
      ],
    });
    parentReads = 0;
    yield* orchestrator.recoverDelegatedTask(childThreadId);
    assert.isBelow(parentReads, EARLIER_JOBS / 2);
    const done = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"]);
    assert.equal(done.subagents.find(({ id }) => id === task.id)?.status, "completed");
    assert.deepEqual(
      done.runs.find(({ id }) => id === parentRun.id)?.delegatedCompletion?.delivery?.taskIds,
      [task.id],
    );
  }).pipe(Effect.provide(layer));
});
