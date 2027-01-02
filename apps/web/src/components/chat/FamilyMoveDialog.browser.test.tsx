import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { createFamilyMoves } from "@t3tools/client-runtime/state/family-move";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FamilyMoveElsewhere,
  FamilyMoveJob,
  FamilyMovePlan,
} from "@t3tools/contracts/familyMoveRpc";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { FamilyMoveWindow } from "./FamilyMoveDialog";

const LAPTOP = EnvironmentId.make("Laptop");
const WORKSHOP = EnvironmentId.make("Workshop");
type Input = Parameters<typeof createFamilyMoves>[1];

const shell = (id: string, parent: string | null, tags: ReadonlyArray<string> = []) =>
  ({
    id: ThreadId.make(id),
    title: id,
    tags,
    status: "completed",
    archivedAt: null,
    deletedAt: null,
    pendingRuntimeRequest: null,
    createdAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
    lineage: {
      parentThreadId: parent === null ? null : ThreadId.make(parent),
      relationshipToParent: parent === null ? null : "subagent",
      rootThreadId: ThreadId.make(parent ?? id),
    },
  }) as unknown as OrchestrationV2ThreadShell;

const THREADS = [
  shell("Release 4.2", null, [LEAD_THREAD_TAG]),
  shell("Payment form", "Release 4.2"),
  shell("Signing setup", "Release 4.2"),
];

const openWindow = (elsewhere?: (threadId: string) => FamilyMoveElsewhere) => {
  const jobsAtom = Atom.make<ReadonlyArray<FamilyMoveJob>>([]).pipe(Atom.keepAlive);
  const plans: Array<FamilyMovePlan> = [];
  const jobOf = (plan: FamilyMovePlan, state: "finishing" | "moving"): FamilyMoveJob => ({
    plan,
    startedAt: "2026-06-20T00:00:00.000Z",
    paused: false,
    pauses: true,
    threads: [
      { threadId: ThreadId.make("Payment form"), state: "failed", error: "No room." },
      { threadId: ThreadId.make("Release 4.2"), state },
    ],
  });
  const done = async () => AsyncResult.success({});
  const moves = createFamilyMoves(
    {
      inspectAtom: Atom.family(({ input }) =>
        Atom.make(
          AsyncResult.success(
            input.threadIds.map((threadId) => ({
              threadId,
              projectId: ProjectId.make("project"),
              obstacle: threadId === "Signing setup" ? { code: "folder" as const } : null,
              ...(elsewhere === undefined ? {} : { elsewhere: elsewhere(threadId) }),
            })),
          ),
        ),
      ),
      jobsAtom: ({ environmentId }) =>
        Atom.make((get) => AsyncResult.success(environmentId === LAPTOP ? get(jobsAtom) : [])),
      start: async (registry, { input: { plan, check } }) => {
        if (check) return AsyncResult.success({});
        plans.push(plan);
        registry.set(jobsAtom, [jobOf(plan, "finishing")]);
        return AsyncResult.success({});
      },
      stop: done,
      stopTurns: async (registry) => {
        registry.set(jobsAtom, [jobOf(plans[0]!, "moving")]);
        return AsyncResult.success({});
      },
      retry: done,
    },
    {
      outboxKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      serverConfigsAtom: Atom.make(
        new Map(
          [LAPTOP, WORKSHOP].map((label) => [
            label,
            { environment: { label, capabilities: { familyMove: true } } },
          ]),
        ) as unknown as Atom.Type<Input["serverConfigsAtom"]>,
      ),
      snapshotAtom: (id) =>
        Atom.make({
          threads: id === LAPTOP ? THREADS : [],
        } as unknown as OrchestrationV2ShellSnapshot),
      connectionPhaseAtom: () => Atom.make("connected" as const),
      subagentsAtom: () => Atom.make(null),
      optionsAtom: () =>
        Atom.make(
          AsyncResult.success({
            options: [
              { environmentId: WORKSHOP, label: "Workshop", projectId: null, reason: null },
            ],
          }),
        ),
      linkNamesAtom: () => Atom.make(AsyncResult.success({ links: [] })),
      adopt: done,
      newId: () => "move",
    },
  );
  const session = moves.open({ environmentId: LAPTOP, threadId: ThreadId.make("Release 4.2") });
  return { session, plans };
};

it("shows a thread on a machine the app never saw, which cannot be chosen", async () => {
  const attic = EnvironmentId.make("Attic");
  const { session } = openWindow((threadId) => ({
    threads:
      threadId !== "Release 4.2"
        ? []
        : [
            {
              environmentId: attic,
              threadId: ThreadId.make("Store texts"),
              parent: { environmentId: LAPTOP, threadId: ThreadId.make("Release 4.2") },
              title: "Store texts",
              machine: "Attic",
              isLead: false,
              linked: true,
            },
          ],
    answered: [attic],
    unasked: [{ environmentId: EnvironmentId.make("Cellar"), machine: "Cellar" }],
  }));
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <FamilyMoveWindow session={session} onClose={() => {}} />
    </RegistryContext.Provider>,
  );
  const dialog = page.getByRole("dialog", { name: "Continue on another machine" });
  const row = dialog.getByRole("listitem", { name: /^Store texts\. Stays on Attic/ });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByText(/This app is not connected to Attic/)).toBeVisible();
  await expect.element(dialog.getByText(/more threads on Cellar/)).toBeVisible();
  await dialog.getByRole("radio", { name: /Choose threads/ }).click();
  await expect.element(dialog.getByRole("checkbox", { name: /Store texts/ })).toBeDisabled();
});

it("offers the four choices, names every row, and turns into the progress of the move", async () => {
  const { session, plans } = openWindow();
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <FamilyMoveWindow session={session} onClose={() => {}} />
    </RegistryContext.Provider>,
  );
  const dialog = page.getByRole("dialog", { name: "Continue on another machine" });
  await expect.element(dialog).toBeVisible();
  const choices = dialog.getByRole("radiogroup", { name: "What moves" });
  await expect.element(choices.getByRole("radio", { name: /threads on Laptop/ })).toBeChecked();
  const tree = dialog.getByRole("list", { name: "What moves where" });
  await expect
    .element(tree.getByRole("listitem", { name: "Payment form. Laptop to Workshop" }))
    .toBeVisible();
  await expect.element(tree.getByText(/Its folder is not a Git repository/)).toBeVisible();

  await choices.getByRole("radio", { name: /Choose threads/ }).click();
  const stuck = tree.getByRole("checkbox", { name: /Signing setup/ });
  await expect.element(stuck).toBeDisabled();
  await tree.getByRole("checkbox", { name: /Payment form/ }).click();
  await expect
    .element(dialog.getByRole("button", { name: "Move 1 thread to Workshop" }))
    .toBeEnabled();
  await tree.getByRole("checkbox", { name: /Payment form/ }).click();
  await dialog.getByRole("button", { name: "Move 2 threads to Workshop" }).click();

  expect(plans).toHaveLength(1);
  const moving = page.getByRole("dialog", { name: "Moving Release 4.2 to Workshop" });
  await expect
    .element(moving.getByRole("progressbar", { name: "Finishing up: 1 of 2 still at work" }))
    .toBeVisible();
  await expect.element(moving.getByText("No room.")).toBeVisible();
  await expect
    .element(moving.getByRole("button", { name: "Try Payment form again" }))
    .toBeVisible();
  await expect
    .element(moving.getByRole("button", { name: "Stop, keep 1 on Laptop" }))
    .toBeVisible();

  // Ends running turns only after it said what that costs.
  await moving.getByRole("button", { name: "Stop turns and move now" }).click();
  await expect.element(moving.getByText(/^Release 4\.2: .* is lost/)).toBeVisible();
  await moving.getByRole("button", { name: "Stop and move" }).click();
  await expect
    .element(moving.getByRole("progressbar", { name: "Moving: 0 of 2 moved" }))
    .toBeVisible();
  await expect
    .element(moving.getByRole("button", { name: "Stop turns and move now" }))
    .not.toBeInTheDocument();
});
