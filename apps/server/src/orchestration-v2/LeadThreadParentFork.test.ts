import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { withOldPlace } from "./LeadOldPlaceFork.ts";
import {
  refuseCaptainForLead,
  refuseLeadTagForCaptain,
  refuseTakeoverForLead,
  withLeadParent,
} from "./LeadThreadParentFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
const leadId = ThreadId.make("lead");
const otherId = ThreadId.make("other-lead");
const parent = (threadId: ThreadId) => ({
  environmentId: EnvironmentId.make("env"),
  threadId,
  title: "Lead",
});
const thread = (over: Partial<OrchestrationV2AppThread> = {}) =>
  ({
    id: ThreadId.make("child"),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "child" },
    tags: ["mine"],
    ...over,
  }) as unknown as OrchestrationV2AppThread;

const setTag = (
  before: OrchestrationV2AppThread,
  tag: string,
  tagged: boolean,
  leadParent?: ReturnType<typeof parent>,
) => {
  const tags = (before.tags ?? []).filter((candidate) => candidate !== tag);
  return withLeadParent(
    before,
    { ...before, tags: tagged ? [...tags, tag] : tags },
    { tag, tagged, leadParent },
    now,
  );
};

it("moves a thread under a lead, to another one, and out again", () => {
  const moved = setTag(thread(), ledByTag(leadId), true, parent(leadId));
  assert.deepEqual(moved.delegatedFrom, parent(leadId));
  assert.deepEqual(moved.autoSettleDisabledAt, now);

  const again = setTag(moved, ledByTag(otherId), true, parent(otherId));
  assert.deepEqual(again.tags, ["mine", ledByTag(otherId)]);
  assert.equal(again.delegatedFrom?.threadId, otherId);

  const released = setTag(again, ledByTag(otherId), false);
  assert.deepEqual(released.tags, ["mine"]);
  assert.isFalse("delegatedFrom" in released);
  assert.isNull(released.autoSettleDisabledAt);
});

it("only links a child that is a lead, so it stays in the thread list", () => {
  const lead = thread({ tags: [LEAD_THREAD_TAG] });
  const linked = setTag(lead, ledByTag(leadId), true, parent(leadId));
  assert.isTrue(linked.tags?.includes(ledByTag(leadId)));
  assert.isUndefined(linked.delegatedFrom);

  // A moved thread that becomes a lead comes back to the list and keeps its link.
  const moved = setTag(thread(), ledByTag(leadId), true, parent(leadId));
  const promoted = setTag(moved, LEAD_THREAD_TAG, true);
  assert.isFalse("delegatedFrom" in promoted);
  assert.isTrue(promoted.tags?.includes(ledByTag(leadId)));
});

it("leaves other tags and another machine's delegates alone", () => {
  const tagged = thread({ tags: ["mine", "more"] });
  assert.strictEqual(withLeadParent(thread(), tagged, { tag: "more", tagged: true }, now), tagged);
  const delegated = thread({ delegatedFrom: parent(otherId) });
  const kept = setTag(delegated, ledByTag(leadId), true, parent(leadId));
  assert.equal(kept.delegatedFrom?.threadId, otherId);
});

it("keeps when the thread became a lead, through later tags", () => {
  const lead = (before: OrchestrationV2AppThread, tagged: boolean, at: DateTime.Utc) =>
    withLeadParent(
      before,
      { ...before, tags: tagged ? [LEAD_THREAD_TAG] : [] },
      { tag: LEAD_THREAD_TAG, tagged },
      at,
    );
  const later = DateTime.add(now, { hours: 1 });
  const first = lead(thread(), true, now);
  assert.deepEqual(first.leadSince, now);
  assert.deepEqual(lead(first, true, later).leadSince, now);
  assert.isNull(lead(first, false, later).leadSince);
  assert.deepEqual(lead(lead(first, false, later), true, later).leadSince, later);
});

it("remembers the place a thread had, and only its own", () => {
  const pinned = thread({ pinnedAt: now, pinOrderKey: "a1" });
  const moved = setTag(pinned, ledByTag(leadId), true, parent(leadId));
  assert.equal(moved.leadPlace?.own?.pinnedAt, "2026-12-25T10:00:00.000Z");
  const again = setTag(moved, ledByTag(otherId), true, parent(otherId));
  assert.deepEqual(again.leadPlace?.leads, [parent(leadId)]);
  assert.deepEqual(again.leadPlace?.own, moved.leadPlace?.own);

  // An app follows a lead that moved, which is no new choice of the user.
  const followed = withLeadParent(
    moved,
    { ...moved, tags: ["mine", ledByTag(otherId)] },
    {
      tag: ledByTag(otherId),
      tagged: true,
      leadParent: parent(otherId),
      leadBefore: ledByTag(leadId),
    },
    now,
  );
  assert.deepEqual(followed.leadPlace, { ...moved.leadPlace!, lead: parent(otherId) });

  // A fork starts as a copy. What the original was under is not where the fork was.
  const copy = { ...again, id: ThreadId.make("fork"), tags: [] };
  const { delegatedFrom: _lead, ...fork } = copy;
  const put = setTag(fork as never, ledByTag(leadId), true, parent(leadId));
  assert.deepEqual(put.leadPlace?.leads, []);
});

it("keeps the lead on another machine that started the thread", () => {
  // P started it, then the user put it under B1 and C.
  const [p, b1, c] = [parent(leadId), parent(otherId), parent(ThreadId.make("third"))];
  const first = setTag(thread({ delegatedFrom: p }), ledByTag(b1.threadId), true, b1);
  const second = setTag(first, ledByTag(c.threadId), true, c);
  assert.deepEqual(second.leadPlace?.leads, [p, b1]);
  const out = (before: OrchestrationV2AppThread, tag: string, lead: typeof p | null) =>
    withLeadParent(before, { ...before, tags: ["mine"] }, { tag, tagged: false }, now, {
      place: before.leadPlace!,
      lead,
      group: null,
    });
  const back = out(second, ledByTag(c.threadId), b1);
  assert.deepEqual([back.tags, back.delegatedFrom], [["mine", ledByTag(b1.threadId)], p]);
  // P is off, so nobody can say that it is still a lead. It is its parent all the same.
  const own = out(back, ledByTag(b1.threadId), null);
  assert.deepEqual([own.tags, own.delegatedFrom, own.leadPlace], [["mine"], p, undefined]);
});

it("does not wake a settled or snoozed thread by giving its pin back", () => {
  const before = thread({ pinnedAt: now, pinOrderKey: "a1" });
  const place = setTag(before, ledByTag(leadId), true, parent(leadId)).leadPlace!;
  const out = (over: Partial<OrchestrationV2AppThread>) =>
    withOldPlace(thread(over), { place, lead: null, group: null }, now, false).pinnedAt;
  assert.isNotNull(out({}));
  assert.isNull(out({ settledOverride: "settled" }));
  assert.isNull(out({ snoozedUntil: now }));
});

it("isolates leads and captains bidirectionally without blocking ordinary threads or detach", () => {
  const ordinary = thread();
  const lead = thread({ id: leadId, tags: [LEAD_THREAD_TAG] });
  const leadWorker = thread({ tags: [ledByTag(leadId)] });
  const captain = thread({
    id: ThreadId.make("captain"),
    captain: { promotedAt: "2026-12-25T10:00:00.000Z" },
  });
  const localCaptainWorker = thread({
    takenOver: {
      at: "2026-12-25T10:00:00.000Z",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("child"),
      },
    },
  });
  const remoteCaptainWorker = thread({
    delegatedFrom: {
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("remote-captain"),
      title: "Remote Captain",
      claimId: "claim-1",
    },
  });

  // Ordinary thread is eligible for both systems.
  assert.isUndefined(refuseCaptainForLead(ordinary));
  assert.isUndefined(refuseTakeoverForLead(ordinary));
  assert.isUndefined(
    refuseLeadTagForCaptain(ordinary, { tag: LEAD_THREAD_TAG, tagged: true }, false),
  );
  assert.isUndefined(
    refuseLeadTagForCaptain(ordinary, { tag: ledByTag(leadId), tagged: true }, false, lead),
  );

  // Lead and lead-managed worker cannot be promoted to or taken over by a captain.
  assert.isDefined(refuseCaptainForLead(lead));
  assert.isDefined(refuseTakeoverForLead(lead));
  assert.isDefined(refuseCaptainForLead(leadWorker));
  assert.isDefined(refuseTakeoverForLead(leadWorker));

  // Captain and captain-managed workers (local, remote claim, or captain parent) cannot become or join a lead.
  for (const candidate of [captain, localCaptainWorker, remoteCaptainWorker]) {
    assert.isDefined(
      refuseLeadTagForCaptain(candidate, { tag: LEAD_THREAD_TAG, tagged: true }, false),
    );
    assert.isDefined(
      refuseLeadTagForCaptain(candidate, { tag: ledByTag(leadId), tagged: true }, false, lead),
    );
    // Explicit untagging / detach stays allowed.
    assert.isUndefined(
      refuseLeadTagForCaptain(candidate, { tag: LEAD_THREAD_TAG, tagged: false }, false),
    );
    assert.isUndefined(
      refuseLeadTagForCaptain(candidate, { tag: ledByTag(leadId), tagged: false }, false),
    );
  }
  assert.isDefined(refuseLeadTagForCaptain(ordinary, { tag: LEAD_THREAD_TAG, tagged: true }, true));
  assert.isDefined(
    refuseLeadTagForCaptain(ordinary, { tag: ledByTag(captain.id), tagged: true }, false, captain),
  );

  // Defense-in-depth in withLeadParent: captain-system threads ignore lead/led-by additions.
  assert.strictEqual(setTag(captain, LEAD_THREAD_TAG, true), captain);
  assert.strictEqual(
    setTag(localCaptainWorker, ledByTag(leadId), true, parent(leadId)),
    localCaptainWorker,
  );
  assert.strictEqual(
    setTag(remoteCaptainWorker, ledByTag(leadId), true, parent(leadId)),
    remoteCaptainWorker,
  );
});

const dispatchModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const stubAdapter = {
  instanceId: dispatchModelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeOrchestratorLayer = (captainsEnabled: boolean) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return ProviderReplayHarness.layerWithRegistry(
    { name: `lead-captain-isolation-${captainsEnabled ? "on" : "off"}` },
    ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: { captainsEnabled },
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  ).pipe(
    Layer.provideMerge(ServerSettings.layerTest({ captainsEnabled })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

it.effect("enforces bidirectional lead/captain isolation across server dispatch paths", () =>
  Effect.gen(function* () {
    const runWith = (captainsEnabled: boolean) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        let seq = 0;
        const nextCmd = () => CommandId.make(`cmd:iso:${++seq}`);
        const createThread = (
          id: string,
          extra: Partial<
            Extract<Parameters<typeof orchestrator.dispatch>[0], { readonly type: "thread.create" }>
          > = {},
        ) =>
          orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: nextCmd(),
            threadId: ThreadId.make(id),
            projectId: ProjectId.make("project:iso"),
            title: id,
            modelSelection: dispatchModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            ...extra,
          });
        const failDispatch = (command: Parameters<typeof orchestrator.dispatch>[0]) =>
          Effect.flip(orchestrator.dispatch(command));

        const ordinaryId = ThreadId.make("thread:ordinary");
        yield* createThread(ordinaryId);

        if (!captainsEnabled) {
          // Labs disabled: captain promotion is refused while leads still work.
          yield* failDispatch({
            type: "thread.captain.set",
            commandId: nextCmd(),
            threadId: ordinaryId,
            captain: true,
          });
          yield* orchestrator.dispatch({
            type: "thread.tag.set",
            commandId: nextCmd(),
            threadId: ordinaryId,
            tag: LEAD_THREAD_TAG,
            tagged: true,
          });
          return;
        }

        // Labs enabled: delegated thread cannot be created as a captain.
        yield* failDispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: nextCmd(),
          threadId: ThreadId.make("thread:delegated-captain"),
          projectId: ProjectId.make("project:iso"),
          title: "delegated-captain",
          modelSelection: dispatchModelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          captain: true,
          linkOrigin: { sessionId: "session-remote", label: "Remote" },
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote"),
            threadId: ThreadId.make("remote-lead"),
            title: "Remote Lead",
          },
        });

        const captainThreadId = ThreadId.make("thread:captain");
        const localWorkerId = ThreadId.make("thread:local-worker");
        const remoteWorkerId = ThreadId.make("thread:remote-worker");
        const leadThreadId = ThreadId.make("thread:lead");
        const leadWorkerId = ThreadId.make("thread:lead-worker");
        for (const id of [
          captainThreadId,
          localWorkerId,
          remoteWorkerId,
          leadThreadId,
          leadWorkerId,
        ]) {
          yield* createThread(id);
        }

        // Set up captain + local taken-over worker + remote claimed worker.
        yield* orchestrator.dispatch({
          type: "thread.captain.set",
          commandId: nextCmd(),
          threadId: captainThreadId,
          captain: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.captain.assign",
          commandId: nextCmd(),
          threadId: localWorkerId,
          captainThreadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.captain-claim.set",
          commandId: nextCmd(),
          threadId: remoteWorkerId,
          claimId: "claim-remote-1",
          captain: {
            environmentId: EnvironmentId.make("remote"),
            threadId: ThreadId.make("remote-captain"),
            title: "Remote Captain",
          },
        });

        // Set up lead + lead-managed worker.
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: leadThreadId,
          tag: LEAD_THREAD_TAG,
          tagged: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: leadWorkerId,
          tag: ledByTag(leadThreadId),
          tagged: true,
          leadParent: {
            environmentId: EnvironmentId.make("local"),
            threadId: leadThreadId,
            title: "Lead",
          },
        });

        // Lead and lead-managed worker cannot be promoted to or taken over/claimed by a captain.
        for (const target of [leadThreadId, leadWorkerId]) {
          yield* failDispatch({
            type: "thread.captain.set",
            commandId: nextCmd(),
            threadId: target,
            captain: true,
          });
          yield* failDispatch({
            type: "thread.captain.assign",
            commandId: nextCmd(),
            threadId: target,
            captainThreadId,
          });
          yield* Effect.flip(
            orchestrator.dispatch({
              type: "thread.captain-claim.set",
              commandId: nextCmd(),
              threadId: target,
              claimId: "claim-refused",
              captain: {
                environmentId: EnvironmentId.make("remote"),
                threadId: ThreadId.make("remote-captain"),
                title: "Remote Captain",
              },
            }),
          );
        }

        // Captain and captain-managed workers cannot become a lead or join one.
        for (const target of [captainThreadId, localWorkerId, remoteWorkerId]) {
          yield* failDispatch({
            type: "thread.tag.set",
            commandId: nextCmd(),
            threadId: target,
            tag: LEAD_THREAD_TAG,
            tagged: true,
          });
          yield* failDispatch({
            type: "thread.tag.set",
            commandId: nextCmd(),
            threadId: target,
            tag: ledByTag(leadThreadId),
            tagged: true,
            leadParent: {
              environmentId: EnvironmentId.make("local"),
              threadId: leadThreadId,
              title: "Lead",
            },
          });
        }
        // An ordinary thread cannot be put under a captain via fork:led-by (even without leadParent).
        yield* failDispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: ordinaryId,
          tag: ledByTag(captainThreadId),
          tagged: true,
        });

        // Tag-only mutation with a >48-char Captain ID (truncated by ledByTag) is also refused,
        // while a >48-char legitimate Lead ID still succeeds.
        const longCaptainId = ThreadId.make(
          "thread:very-long-captain-prefix-exceeding-forty-eight-characters-123456",
        );
        const longLeadId = ThreadId.make(
          "thread:very-long-lead-prefix-exceeding-forty-eight-characters-654321",
        );
        const longTargetId = ThreadId.make("thread:long-tag-target");
        for (const id of [longCaptainId, longLeadId, longTargetId]) {
          yield* createThread(id);
        }
        yield* orchestrator.dispatch({
          type: "thread.captain.set",
          commandId: nextCmd(),
          threadId: longCaptainId,
          captain: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: longLeadId,
          tag: LEAD_THREAD_TAG,
          tagged: true,
        });
        yield* failDispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: longTargetId,
          tag: ledByTag(longCaptainId),
          tagged: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: longTargetId,
          tag: ledByTag(longLeadId),
          tagged: true,
        });

        // Explicit detach / demotion re-enables the other system cleanly.
        yield* orchestrator.dispatch({
          type: "thread.captain.assign",
          commandId: nextCmd(),
          threadId: localWorkerId,
          captainThreadId: null,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: localWorkerId,
          tag: LEAD_THREAD_TAG,
          tagged: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: nextCmd(),
          threadId: leadThreadId,
          tag: LEAD_THREAD_TAG,
          tagged: false,
        });
        yield* orchestrator.dispatch({
          type: "thread.captain.set",
          commandId: nextCmd(),
          threadId: leadThreadId,
          captain: true,
        });
      }).pipe(Effect.scoped, Effect.provide(makeOrchestratorLayer(captainsEnabled)));

    yield* runWith(false);
    yield* runWith(true);
  }),
);
