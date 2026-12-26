// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork surface against upstream merges
import type { LeadThreadActions } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

const calls = vi.hoisted(() => ({
  catchUp: vi.fn(),
  run: vi.fn(),
  chooseOption: vi.fn(async (..._args: unknown[]) => 1),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("../../i18n/messages.ts", () => ({ useMessages: () => mSource }));
vi.mock("../../state/server.ts", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../ui/uikit.ts", () => ({ chooseOption: calls.chooseOption }));
vi.mock("./leadThreadMenu.ts", () => ({ leadThreadMenu: { run: calls.run } }));
vi.mock("./useLeadCatchUp.ts", () => ({ useLeadCatchUp: () => ({ catchUp: calls.catchUp }) }));
vi.mock("../../state/leadThreads.ts", () => ({
  leadThreads: {
    enabledAtom: () => true,
    isLeadAtom: () => true,
    actionsAtom: (): LeadThreadActions => ({
      toggle: "stop",
      leads: [],
      canTakeOut: false,
      startsFresh: false,
      savesStartsFresh: false,
      checkIns: [
        { id: "off", label: "Off", everyMs: null, current: true },
        { id: "hourly", label: "Every hour", everyMs: 3_600_000, current: false },
      ],
    }),
  },
}));

import { useLeadTitleMenu } from "./useLeadTitleMenu.ts";

it("puts a lead's actions around the thread's own in its title menu, and runs both", async () => {
  const ref = { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("lead") };
  const own = vi.fn();
  const menu = useLeadTitleMenu(
    ref,
    { lineage: { relationshipToParent: null } } as EnvironmentThreadShell,
    { items: [{ id: "pinThread", title: "Pin", group: "thread", on: false }], onSelect: own },
  )!;
  expect(menu.items.map(({ title }) => title)).toEqual([
    "Catch me up",
    "Pin",
    "Stop leading: make this a normal thread",
    "Start fresh when it gets long",
    "Check-ins",
  ]);

  await menu.onSelect("pinThread");
  expect(own).toHaveBeenCalledWith("pinThread");
  await menu.onSelect("lead-catch-me-up");
  expect(calls.catchUp).toHaveBeenCalledWith(ref);
  await menu.onSelect("lead:check-ins");
  expect(calls.chooseOption.mock.calls[0]![1]).toEqual([
    { title: "Off", selected: true },
    { title: "Every hour", selected: false },
  ]);
  expect(calls.run).toHaveBeenLastCalledWith(ref, "lead:check-ins:hourly", mSource);
});
