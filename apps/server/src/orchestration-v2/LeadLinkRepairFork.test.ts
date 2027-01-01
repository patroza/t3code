import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import { repairLeadLinks } from "./LeadLinkRepairFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const here = EnvironmentId.make("environment:here");
const box = EnvironmentId.make("environment:box");
const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for lead links"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "lead-links" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const makeThreads = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  let commands = 0;
  const commandId = () => CommandId.make(`command:${++commands}`);

  const tag = (threadId: ThreadId, name: string, leadParent?: ThreadId, tagged = true) =>
    orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: commandId(),
      threadId,
      tag: name,
      tagged,
      ...(leadParent === undefined
        ? {}
        : { leadParent: { environmentId: here, threadId: leadParent, title: "The lead" } }),
    });
  const create = Effect.fnUntraced(function* (
    name: string,
    over: {
      readonly launchedFrom?: OrchestrationV2ThreadReference;
      readonly isClaim?: boolean;
    } = {},
  ) {
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      // From a linked machine, like most threads the release hit.
      linkOrigin: { sessionId: "link", label: "Laptop" },
      ...(over.launchedFrom === undefined ? {} : { launchedFrom: over.launchedFrom }),
      ...(over.isClaim === true
        ? { delegatedFrom: { environmentId: here, threadId: leadId, title: "The lead" } }
        : {}),
      commandId: commandId(),
      threadId,
      projectId: ProjectId.make("project:lead-links"),
      title: name,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return threadId;
  });
  const leadId = ThreadId.make("thread:lead");
  yield* create("lead");
  yield* tag(leadId, LEAD_THREAD_TAG);

  /** Rewrites a stored thread in a way no command of today does. */
  const rewrite = Effect.fnUntraced(function* (
    threadId: ThreadId,
    change: Partial<OrchestrationV2AppThread>,
  ) {
    const thread = yield* projections.getThread(threadId);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:rewrite:${++commands}`),
          type: "thread.tags-updated",
          threadId,
          providerInstanceId: instanceId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, ...change },
        },
      ],
    });
  });
  const release = (threadId: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.delegated-from.release",
      commandId: commandId(),
      threadId,
      environmentId: here,
      parentThreadId: leadId,
      sameEnvironment: true,
    });
  return { orchestrator, projections, leadId, commandId, create, tag, rewrite, release };
});

describe("links between threads and their lead", () => {
  it.effect("outlive the release of parents that have no task for a thread", () =>
    Effect.gen(function* () {
      const { projections, leadId, create, tag, rewrite, release } = yield* makeThreads;
      const led = yield* create("led");
      yield* tag(led, ledByTag(leadId), leadId);
      // A lead that came back from another machine names the parent whose task it has.
      const hasTask = yield* create("has-task", { isClaim: true });
      yield* rewrite(hasTask, { forkedFrom: { type: "node", nodeId: NodeId.make("task") } });
      for (const threadId of [led, hasTask]) {
        const before = yield* projections.getThread(threadId);
        assert.equal(before.delegatedFrom?.threadId, leadId);
        yield* release(threadId);
        assert.deepEqual(yield* projections.getThread(threadId), before);
      }

      const falseClaim = yield* create("false-claim", { isClaim: true });
      yield* release(falseClaim);
      assert.isUndefined((yield* projections.getThread(falseClaim)).delegatedFrom);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("come back where only the lead's tag is left, and nowhere else", () =>
    Effect.gen(function* () {
      const { orchestrator, projections, leadId, commandId, create, tag, rewrite } =
        yield* makeThreads;
      const led = ledByTag(leadId);
      const farLead = ThreadId.make("thread:far-lead");

      const lost = yield* create("lost");
      yield* tag(lost, led);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: commandId(),
        threadId: lost,
      });
      const far = yield* create("far", {
        launchedFrom: { environmentId: box, threadId: farLead, title: "Far lead" },
      });
      yield* tag(far, ledByTag(farLead));
      const lostFork = yield* create("lost-fork", { launchedFrom: { threadId: leadId } });
      yield* tag(lostFork, led);
      const forked = {
        parentThreadId: lost,
        relationshipToParent: "fork" as const,
        rootThreadId: lost,
      };
      yield* rewrite(lostFork, { lineage: forked });

      const takenOut = yield* create("taken-out", { launchedFrom: { threadId: leadId } });
      yield* tag(takenOut, led, leadId);
      yield* tag(takenOut, led, undefined, false);
      const subLead = yield* create("sub-lead");
      yield* tag(subLead, LEAD_THREAD_TAG);
      yield* tag(subLead, led, leadId);
      const unknown = yield* create("unknown");
      yield* tag(unknown, ledByTag(farLead));
      const fork = yield* create("fork");
      yield* tag(fork, led);
      yield* rewrite(fork, { lineage: forked });
      const subagent = yield* create("subagent");
      yield* tag(subagent, led);
      yield* rewrite(subagent, {
        lineage: { ...forked, relationshipToParent: "subagent" },
      });
      const noLead = yield* create("no-lead");
      const ofNoLead = yield* create("of-no-lead");
      yield* tag(ofNoLead, ledByTag(noLead));
      const archivedLead = yield* create("archived-lead");
      yield* tag(archivedLead, LEAD_THREAD_TAG);
      const ofArchived = yield* create("of-archived");
      yield* tag(ofArchived, ledByTag(archivedLead));
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: commandId(),
        threadId: archivedLead,
      });

      const all = [
        lost,
        far,
        lostFork,
        takenOut,
        subLead,
        unknown,
        fork,
        subagent,
        ofNoLead,
        ofArchived,
      ];
      const read = Effect.forEach(all, (threadId) => projections.getThread(threadId));
      const before = yield* read;
      yield* TestClock.adjust("1 hour");
      yield* repairLeadLinks(here);
      const after = yield* read;

      const lead = { environmentId: here, threadId: leadId, title: "lead" };
      const links = [lead, { environmentId: box, threadId: farLead, title: "Far lead" }, lead];
      for (const [index, thread] of after.entries()) {
        const link = links[index];
        // Nothing but the link changes: not the tags, nor what settles, snoozes or reads it.
        assert.deepEqual(
          thread,
          link === undefined
            ? before[index]
            : {
                ...before[index]!,
                delegatedFrom: link,
                autoSettleDisabledAt: thread.autoSettleDisabledAt,
              },
          thread.title,
        );
      }
      assert.isNotNull(after[0]!.autoSettleDisabledAt ?? null);

      // The next start finds nothing to do.
      yield* repairLeadLinks(here);
      assert.deepEqual(yield* read, after);
    }).pipe(Effect.provide(layerTest)),
  );
});
