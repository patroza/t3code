import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LEAD_THREAD_INSTRUCTIONS, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";

import { leadThreadsEnabled, withLeadInstructions } from "./LeadThreadTurnFork.ts";

const turn = (
  text: string,
  tags: ReadonlyArray<string>,
  inlineContextLength?: number,
  relationshipToParent: "subagent" | null = null,
) =>
  ({
    appThread: { tags, lineage: { relationshipToParent } },
    message: { text },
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
