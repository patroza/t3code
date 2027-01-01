import { assert, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  breakTag,
  catchUpMessageId,
  catchUpPeriod,
  caughtUpTag,
  LEAD_THREAD_INSTRUCTIONS,
  LEAD_THREAD_TAG,
  ledByTag,
} from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";

import { isLeadChild, noteLinkedSender } from "./LeadFamilyFork.ts";
import { leadThreadsEnabled, withLeadInstructions } from "./LeadThreadTurnFork.ts";

const turn = (
  text: string,
  tags: ReadonlyArray<string>,
  inlineContextLength?: number,
  relationshipToParent: "subagent" | null = null,
) =>
  ({
    appThread: { tags, lineage: { relationshipToParent } },
    message: { messageId: "message", text },
    ...(inlineContextLength === undefined ? {} : { inlineContextLength }),
  }) as unknown as Parameters<typeof withLeadInstructions>[0];

it("gives only a lead's prompts the lead rules, as inline context", () => {
  const handoff = "earlier context\n\n";
  const lead = withLeadInstructions(turn(`${handoff}ship it`, [LEAD_THREAD_TAG], handoff.length));
  assert.isTrue(lead.message.text.startsWith(LEAD_THREAD_INSTRUCTIONS));
  assert.equal(lead.message.text.slice(lead.inlineContextLength), "ship it");

  const normal = turn("ship it", ["other"]);
  assert.strictEqual(withLeadInstructions(normal), normal);
  // A lead's child is created as a copy of it, tags included.
  const child = turn("ship it", [LEAD_THREAD_TAG], undefined, "subagent");
  assert.strictEqual(withLeadInstructions(child), child);
  const command = turn("/compact", [LEAD_THREAD_TAG]);
  assert.strictEqual(withLeadInstructions(command), command);
});

it("tells a lead asked to catch the user up which period, whatever they wrote since", () => {
  const at = (iso: string) => Date.parse(`2026-12-${iso}:00.000Z`);
  const [leftMs, backMs, nowMs] = [at("26T22:40"), at("27T06:58"), at("27T07:37")];
  const night = breakTag({ startMs: leftMs, leftMs, backMs });
  const instructions = (tags: ReadonlyArray<string>, messageId: string) => {
    const asked = turn("Catch me up", [LEAD_THREAD_TAG, ...tags]);
    return withLeadInstructions(
      { ...asked, message: { ...asked.message, messageId: MessageId.make(messageId) } },
      null,
      catchUpPeriod({
        thread: asked.appThread,
        leadThreadId: "lead",
        messageId,
        ledSinceMs: at("20T08:00"),
        nowMs,
        serverTimeZone: "UTC",
      }),
    ).message.text;
  };
  const id = catchUpMessageId("lead", turn("", [night]).appThread, leftMs, "Europe/Berlin");
  assert.include(instructions([night], id), "from Saturday 26 December at 23:40");
  // An older app names the user's last message.
  const old = instructions([night], `catch-me-up:${at("27T07:36")}:lead`);
  assert.include(old, "from Saturday 26 December at 22:40 (2026-12-26T22:40:00.000Z)");
  // Everything since the last summary, with the night first.
  const next = instructions([night, caughtUpTag(at("26T08:22"))], id);
  assert.include(next, "from Saturday 26 December at 09:22");
  assert.include(next, "They were away from Saturday 26 December at 23:40");
  assert.include(instructions([], "catch-me-up:1:lead"), "from Sunday 20 December at 08:00");
  const other = turn("Catch me up", [LEAD_THREAD_TAG]);
  assert.notInclude(withLeadInstructions(other).message.text, "<catch_me_up>");
});

it.effect("is on unless T3CODE_FEATURE_FLAGS switches it off", () =>
  Effect.gen(function* () {
    for (const [flags, expected] of [
      [undefined, true],
      ["secret_providers", true],
      ["secret_providers, lead_threads=false", false],
    ] as const) {
      const enabled = yield* leadThreadsEnabled.pipe(
        Effect.provideService(HostProcess.Environment, { T3CODE_FEATURE_FLAGS: flags }),
      );
      assert.equal(enabled, expected);
    }
  }),
);

it.effect("counts every thread whose cards a lead shows, and no other", () =>
  Effect.gen(function* () {
    const from = { environmentId: "laptop", threadId: "remote-lead", title: "Lead" };
    const child = (thread: Record<string, unknown>, parentTags: ReadonlyArray<string> = []) =>
      isLeadChild(
        {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { tags: parentTags, lineage: { relationshipToParent: null } },
            }),
        } as unknown as Parameters<typeof isLeadChild>[0],
        {
          tags: [],
          lineage: { relationshipToParent: null },
          ...thread,
        } as unknown as Parameters<typeof isLeadChild>[1],
      );
    const subagent = { lineage: { relationshipToParent: "subagent", parentThreadId: "parent" } };
    assert.isTrue(yield* child(subagent, [LEAD_THREAD_TAG]));
    assert.isFalse(yield* child(subagent));
    assert.isTrue(yield* child({ tags: [ledByTag("lead")] }));
    assert.isFalse(yield* child({}));
    // Another machine's parent is known by what its server says when it calls.
    assert.isFalse(yield* child({ delegatedFrom: from }));
    noteLinkedSender(from, "1");
    assert.isTrue(yield* child({ delegatedFrom: from }));
    noteLinkedSender(from, "0");
    assert.isFalse(yield* child({ delegatedFrom: from }));
  }),
);
