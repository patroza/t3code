import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";

import { withOldPlace } from "./LeadOldPlaceFork.ts";
import { withLeadParent } from "./LeadThreadParentFork.ts";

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
