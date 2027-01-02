import { RegistryContext } from "@effect/atom-react";
import type { HandoffRequestItem } from "@t3tools/client-runtime/handoff-request";
import { familyKey } from "@t3tools/client-runtime/state/family-move";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";

import { familyMoves } from "~/state/familyMove";
import { HandoffRequestCard } from "./HandoffRequestCard";

const ref = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("lead") };

const buttonsFor = (threads: HandoffRequestItem["threads"]) => {
  // Made here, as a value nobody listens to is dropped once this turn ends.
  const registry = AtomRegistry.make({
    initialValues: [[familyMoves.hasFamilyAtom(familyKey(ref)), true]],
  });
  const html = renderToStaticMarkup(
    <RegistryContext value={registry}>
      <HandoffRequestCard
        environmentId={ref.environmentId}
        visibility="local"
        item={
          {
            type: "handoff_request",
            id: "item",
            threadId: ref.threadId,
            handoffStatus: "pending",
            threads,
          } as unknown as HandoffRequestItem
        }
      />
    </RegistryContext>,
  );
  return [...html.matchAll(/<button[^>]*>([^<]*(?:<(?!\/button)[^<]*)*)<\/button>/g)]
    .map(([, inner]) => inner!.replace(/<[^>]*>/g, ""))
    .filter((label) => /^(Move|Not now)/.test(label));
};

it("puts what the agent suggested first, and keeps the other way", () => {
  const withThreads = "Move with its threads…";
  expect(buttonsFor("machine")).toEqual([withThreads, "Move", "Not now"]);
  expect(buttonsFor("everywhere")).toEqual([withThreads, "Move", "Not now"]);
  expect(buttonsFor("thread")).toEqual(["Move", withThreads, "Not now"]);
  expect(buttonsFor(undefined)).toEqual(["Move", withThreads, "Not now"]);
});
