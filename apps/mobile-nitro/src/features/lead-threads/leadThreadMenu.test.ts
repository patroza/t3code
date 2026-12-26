// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork surface against upstream merges
import type { LeadThreadActions } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  putUnderLead: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
}));

vi.mock("../../platform/native.ts", () => ({ randomUUID: () => "id" }));
vi.mock("../../ui/uikit.ts", () => ({ showAlert: vi.fn() }));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../state/leadThreads.ts", () => ({
  leadThreads: {
    actionsAtom: () =>
      Atom.make<LeadThreadActions>({
        toggle: "make",
        leads: [{ ref: lead, title: "Checkout" }],
        canTakeOut: true,
        startsFresh: null,
        savesStartsFresh: false,
        checkIns: [],
      }),
    putUnderLead: state.putUnderLead,
  },
}));

import { runLeadRowMenu, withLeadRowMenu } from "./leadThreadMenu.ts";

const environmentId = EnvironmentId.make("here");
const lead = { environmentId, threadId: ThreadId.make("lead") };
const pressed = { environmentId, id: ThreadId.make("pressed") } as EnvironmentThreadShell;

it("adds the lead actions to a row's menu and runs them on the pressed thread", () => {
  const menu = withLeadRowMenu(
    [
      { id: "settle", title: "Settle" },
      { id: "more", title: "More", children: [{ id: "copy-thread", title: "Copy thread" }] },
    ],
    pressed,
    mSource,
  );
  const more = menu.find(({ id }) => id === "more")?.children ?? [];
  expect(more.map(({ title }) => title)).toEqual([
    "Make this a lead thread",
    "Put under a lead",
    "Take out of its lead",
    "Copy thread",
  ]);

  expect(runLeadRowMenu(pressed, more[1]!.children![0]!.id, mSource)).toBe(true);
  expect(state.putUnderLead).toHaveBeenCalledWith(
    expect.anything(),
    { environmentId, threadId: pressed.id },
    expect.objectContaining({ ref: lead }),
    expect.any(Function),
  );
  expect(runLeadRowMenu(pressed, "archive", mSource)).toBe(false);
});
