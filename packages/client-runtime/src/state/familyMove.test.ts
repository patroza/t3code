import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FamilyMoveElsewhere,
  FamilyMoveInspected,
  FamilyMoveJob,
  FamilyMovePlan,
  FamilyMoveThreadState,
} from "@t3tools/contracts/familyMoveRpc";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag, wasLedByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import {
  createFamilyMoves,
  createMovesWhileWorking,
  familyKey,
  familyMoveOf,
  familyMovePage,
  type FamilyMoveView,
  familyProgress,
  familyText,
  moveFailure,
  movedStatusLabel,
} from "./familyMove.ts";
import { familyObstacleLabel, type FamilyPlace, familyTree } from "./familyMoveTree.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const LAPTOP = "Laptop";
const MINI = "Mac mini";
const WORKSHOP = "Workshop";
const ref = (machine: string, id: string) => ({
  environmentId: EnvironmentId.make(machine),
  threadId: ThreadId.make(id),
});
let order = 0;
const shell = (
  id: string,
  over: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  tags: [],
  status: "completed",
  createdAt: DateTime.add(v2Now, { seconds: (order += 1) }),
  ...over,
});
const lead = (id: string, over: Partial<OrchestrationV2ThreadShell> = {}) =>
  shell(id, { ...over, tags: [LEAD_THREAD_TAG, ...(over.tags ?? [])] });
/** A child on its parent's machine, and one on another. */
const below = (parent: string): Partial<OrchestrationV2ThreadShell> => ({
  lineage: {
    ...v2ThreadShell.lineage,
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
  },
});
const sentBy = (machine: string, parent: string): Partial<OrchestrationV2ThreadShell> => ({
  delegatedFrom: { ...ref(machine, parent), title: parent },
});

/** The family of the approved pictures. */
const family = () => ({
  [LAPTOP]: [
    lead("Release 4.2"),
    lead("Checkout rewrite", { tags: [ledByTag("Release 4.2")] }),
    shell("Payment form", {
      ...below("Checkout rewrite"),
      // A message waits behind the turn at work.
      status: "queued",
      latestRunStartedAt: null,
      activityRunStatus: "running",
      activityRunStartedAt: v2Now,
    }),
    shell("Receipt emails", below("Checkout rewrite")),
    shell("Changelog and docs", below("Release 4.2")),
  ],
  [MINI]: [
    lead("iOS build", sentBy(LAPTOP, "Release 4.2")),
    shell("Signing setup", below("iOS build")),
    shell("TestFlight upload", below("iOS build")),
  ],
  [WORKSHOP]: [shell("Something else")],
});
type Machines = Record<string, ReadonlyArray<OrchestrationV2ThreadShell>>;
const placesOf = (machines: Machines): ReadonlyArray<FamilyPlace> =>
  Object.entries(machines).map(([machine, threads]) => ({
    environmentId: EnvironmentId.make(machine),
    machine,
    connected: true,
    able: true,
    threads,
  }));
const root = ref(LAPTOP, "Release 4.2");
const say = (text: Parameters<typeof familyText>[0]) => familyText(text, mSource);

it("finds a family on every machine, each thread before those under it", () => {
  const tree = (machines: Machines) =>
    familyTree(placesOf(machines), root).map(({ depth, title, machine }) => [
      depth,
      title,
      machine,
    ]);
  const expected = [
    [0, "Release 4.2", LAPTOP],
    [1, "Checkout rewrite", LAPTOP],
    [2, "Payment form", LAPTOP],
    [2, "Receipt emails", LAPTOP],
    [1, "Changelog and docs", LAPTOP],
    [1, "iOS build", MINI],
    [2, "Signing setup", MINI],
    [2, "TestFlight upload", MINI],
  ];
  const all = family();
  expect(tree(all)).toEqual(expected);
  // What only looks like part of it: archived, left behind, or the provider's own subagent.
  expect(
    tree({
      ...all,
      [LAPTOP]: [
        ...all[LAPTOP],
        shell("archived", { ...below("Release 4.2"), archivedAt: v2Now }),
        shell("left", {
          ...below("Release 4.2"),
          handoff: { state: "departed", handoffId: "h", label: MINI, ...ref(MINI, "elsewhere") },
        }),
      ],
    }),
  ).toEqual(expected);
  // A child that still names the place its lead has left belongs to the lead where it is now.
  const moved = family();
  const [top, ...rest] = moved[LAPTOP];
  expect(
    tree({
      ...moved,
      [LAPTOP]: [
        {
          ...top!,
          handoff: { state: "departed", handoffId: "h", label: WORKSHOP, ...ref(WORKSHOP, "new") },
        },
        ...rest,
      ],
      [WORKSHOP]: [lead("new", { movedFrom: root })],
    }).slice(0, 2),
  ).toEqual([
    [0, "new", WORKSHOP],
    [1, "Checkout rewrite", LAPTOP],
  ]);
});

it("lets a lead or a thread with others under it leave while it works, and no single one", () => {
  const registry = AtomRegistry.make();
  const all: Machines = {
    ...family(),
    [LAPTOP]: [
      ...family()[LAPTOP],
      shell("parent"),
      shell("child", below("parent")),
      shell("only an old one"),
      shell("archived", { ...below("only an old one"), archivedAt: v2Now }),
      shell("sent away"),
      shell("goes along", {
        handoff: {
          state: "departing",
          handoffId: "h",
          environmentId: EnvironmentId.make(MINI),
          label: MINI,
          family: "move",
        },
      }),
    ],
  };
  const isOld = Atom.make(false);
  const readDetails: Array<string> = [];
  const moves = createMovesWhileWorking({
    serverConfigsAtom: Atom.make(
      (get) =>
        new Map(
          Object.keys(all).map((label) => [
            EnvironmentId.make(label),
            { environment: { label, capabilities: get(isOld) ? {} : { familyMove: true } } },
          ]),
        ) as unknown as Atom.Type<Input["serverConfigsAtom"]>,
    ),
    snapshotAtom: Atom.family((id: EnvironmentId) =>
      Atom.make({ threads: all[id] } as unknown as OrchestrationV2ShellSnapshot),
    ),
    connectionPhaseAtom: () => Atom.make("connected" as const),
    subagentsAtom: ({ threadId }) => {
      readDetails.push(threadId);
      const remoteChild = { ...ref("Attic", "there"), label: "Attic" };
      return Atom.make({
        subagents: threadId === "sent away" ? [{ remoteChild, title: "There" }] : [],
      } as unknown as Atom.Type<ReturnType<Input["subagentsAtom"]>>);
    },
  });
  const listed = (id: string, machine = LAPTOP) =>
    registry.get(moves.listedAtom(familyKey(ref(machine, id))));
  expect(["Release 4.2", "parent"].map((id) => listed(id))).toEqual([true, true]);
  // Its entry opens the progress of the family it moves with.
  expect(listed("goes along")).toBe(true);
  expect(["child", "only an old one", "sent away"].map((id) => listed(id))).toEqual([
    false,
    false,
    false,
  ]);
  // A list of many threads opens none of them.
  expect(readDetails).toEqual([]);
  expect(registry.get(moves.openAtom(familyKey(ref(LAPTOP, "sent away"))))).toBe(true);
  expect(registry.get(moves.openAtom(familyKey(ref(LAPTOP, "child"))))).toBe(false);
  // A server too old for the move of a family still refuses while a turn runs.
  registry.set(isOld, true);
  expect(listed("Release 4.2")).toBe(false);
});

type Input = Parameters<typeof createFamilyMoves>[1];
const openDialog = (
  obstacles: Record<string, FamilyMoveInspected["obstacle"]> = {},
  leaves: Record<string, FamilyMoveInspected["leaves"]> = {},
  suggested = WORKSHOP,
  elsewhere: Record<string, FamilyMoveElsewhere> = {},
  machines: Machines = family(),
  /** Machines new enough to let every thread finish before the first one leaves. */
  pausing: ReadonlyArray<string> = [],
) => {
  let ids = 0;
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  /** Atoms that nothing reads are dropped a moment later. */
  const later = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const machinesAtom = Atom.make<Machines>(machines);
  /** Null is a machine that has not said yet. */
  const jobsAtom = Atom.make<Record<string, ReadonlyArray<FamilyMoveJob> | null>>({});
  const offAtom = Atom.make("");
  const isAskingAtom = Atom.make(false);
  /** A machine that takes long to say anything of its threads. */
  const slowAtom = Atom.make("");
  const asked: Array<string> = [];
  const answer = Atom.family((key: string) => {
    const {
      machine,
      threadIds,
      leaves: isSlow,
    } = JSON.parse(key) as {
      machine: string;
      threadIds: ReadonlyArray<ThreadId>;
      leaves: boolean;
    };
    return Atom.make((get) => {
      if (get(slowAtom) === machine) return AsyncResult.initial(true);
      asked.push(key);
      return AsyncResult.success(
        threadIds.map((threadId) => ({
          threadId,
          projectId: ProjectId.make("project"),
          obstacle: obstacles[threadId] ?? null,
          ...(leaves[threadId] === undefined ? {} : { leaves: leaves[threadId] }),
          ...(isSlow || elsewhere[threadId] === undefined
            ? {}
            : { elsewhere: elsewhere[threadId] }),
        })),
      );
    });
  });
  const jobs = Atom.family((id: string) =>
    Atom.make((get) => {
      const said = get(jobsAtom)[id];
      return said === null ? AsyncResult.initial(true) : AsyncResult.success(said ?? []);
    }),
  );
  const started: Array<{
    readonly environmentId: EnvironmentId;
    readonly input: { readonly plan: FamilyMovePlan; readonly check: boolean };
  }> = [];
  /** Machines asked to end the turns their part waits for. */
  const cut: Array<string> = [];
  const refusing = { machine: "" };
  const done = async () => AsyncResult.success({});
  const server: Parameters<typeof createFamilyMoves>[0] = {
    inspectAtom: ({ environmentId, input }) =>
      answer(JSON.stringify({ machine: environmentId, ...input })),
    jobsAtom: ({ environmentId }) => jobs(environmentId),
    start: async (_registry, target) => {
      started.push(target);
      return target.environmentId === refusing.machine && target.input.check
        ? AsyncResult.fail({ reason: "changed", message: "" })
        : AsyncResult.success({});
    },
    stop: done,
    stopTurns: async (_registry, { environmentId }) => {
      cut.push(environmentId);
      return AsyncResult.success({});
    },
    retry: done,
  };
  const optionsAtom = Atom.make((get) =>
    get(isAskingAtom)
      ? AsyncResult.initial(true)
      : AsyncResult.success({
          options: [MINI, WORKSHOP].map((label) => ({
            environmentId: EnvironmentId.make(label),
            label,
            projectId: null,
            reason: null,
          })),
        }),
  );
  const moves = createFamilyMoves(server, {
    serverConfigsAtom: Atom.make(
      new Map(
        [LAPTOP, MINI, WORKSHOP].map((label) => [
          EnvironmentId.make(label),
          {
            environment: {
              label,
              capabilities: { familyMove: true, familyMovePause: pausing.includes(label) },
            },
          },
        ]),
      ) as unknown as Atom.Type<Input["serverConfigsAtom"]>,
    ),
    snapshotAtom: Atom.family((id: EnvironmentId) =>
      Atom.make(
        (get) =>
          ({ threads: get(machinesAtom)[id] ?? [] }) as unknown as OrchestrationV2ShellSnapshot,
      ),
    ),
    connectionPhaseAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => (get(offAtom) === id ? ("offline" as const) : ("connected" as const))),
    ),
    subagentsAtom: () => Atom.make(null),
    optionsAtom: () => optionsAtom,
    linkNamesAtom: () => Atom.make(AsyncResult.success({ links: [] })),
    outboxKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
    adopt: async () => AsyncResult.success({}),
    newId: () => `move ${(ids += 1)}`,
  });
  const session = moves.open(root, { destination: EnvironmentId.make(suggested) });
  const close = registry.mount(session.viewAtom);
  session.remember(registry, "choose");
  const view = <Kind extends FamilyMoveView["kind"]>(kind: Kind) => {
    const now = registry.get(session.viewAtom);
    expect(now.kind).toBe(kind);
    return now as Extract<FamilyMoveView, { kind: Kind }>;
  };
  const goes = () =>
    view("choose").rows.flatMap(({ title, machine, to }) =>
      to === null ? [] : [`${title}: ${machine} to ${to}`],
    );
  return {
    registry,
    later,
    moves,
    close,
    session,
    view,
    goes,
    machinesAtom,
    jobsAtom,
    offAtom,
    isAskingAtom,
    slowAtom,
    asked,
    started,
    cut,
    refusing,
  };
};

it("starts with the threads on this machine, and shows for each choice what goes and what stays", () => {
  const { registry, session, view, goes } = openDialog(
    { "Signing setup": { code: "folder" } },
    { "Release 4.2": { olderMessages: 3100, ignoredFiles: false, attachments: false } },
  );
  const { choices, action, rows, notes } = view("choose");
  expect(choices.map(({ label, count, selected }) => [say(label), say(count!), selected])).toEqual([
    ["Just this lead", "1 thread", false],
    ["Also its threads on Laptop", "5 threads", true],
    ["All its threads, everywhere", "7 of 8 threads", false],
    ["Choose threads", "5 of 8 threads", false],
  ]);
  expect(goes()).toHaveLength(5);
  expect(action).toMatchObject({ enabled: true });
  expect(say(action.label)).toBe("Move 5 threads to Workshop");
  const linesOf = (title: string) =>
    view("choose")
      .rows.find((row) => row.title === title)!
      .lines.map(say);
  expect(linesOf("Release 4.2")).toEqual(["Left on Laptop: 3100 older messages."]);
  expect(linesOf("Payment form")).toEqual(["Working. Moves when its turn ends."]);
  expect(say(notes[0]!)).toBe("iOS build stays, and still reports to Release 4.2.");
  // A screen reader hears the whole row.
  expect(say(rows[1]!.label)).toBe("Checkout rewrite. Laptop to Workshop");
  expect(say(rows[5]!.label)).toBe("iOS build. Stays on Mac mini");

  session.setChoice(registry, "thread");
  expect(goes()).toEqual(["Release 4.2: Laptop to Workshop"]);
  session.setChoice(registry, "everywhere");
  expect(goes()).toHaveLength(7);
  expect(linesOf("Signing setup")).toEqual(["Can’t move. Its folder is not a Git repository."]);
  session.setChoice(registry, "own");
  const keyOf = (machine: string, id: string) => threadKey(ref(machine, id));
  session.toggle(registry, keyOf(LAPTOP, "Receipt emails"));
  session.toggle(registry, keyOf(MINI, "iOS build"));
  expect(goes()).toEqual([
    "Release 4.2: Laptop to Workshop",
    "Checkout rewrite: Laptop to Workshop",
    "Payment form: Laptop to Workshop",
    "Changelog and docs: Laptop to Workshop",
    "iOS build: Mac mini to Workshop",
  ]);
  expect(view("choose").rows.find(({ title }) => title === "Signing setup")!.check).toEqual({
    checked: false,
    disabled: true,
  });
});

it("says that threads pause where their server does that, and ends turns only there and once confirmed", async () => {
  const { registry, session, view, jobsAtom, started, cut } = openDialog(
    {},
    {},
    WORKSHOP,
    {},
    family(),
    [LAPTOP],
  );
  const row = view("choose").rows.find(({ title }) => title === "Payment form")!;
  expect(row.lines.map(say)).toEqual(["Working. The move waits until its turn ends."]);
  expect(say(view("choose").notes[0]!)).toMatch(/^These threads pause first: each finishes/);
  session.setChoice(registry, "everywhere");
  expect(say(view("choose").notes[0]!)).toMatch(/^Threads on Laptop pause first: each finishes/);

  await session.start(registry);
  const { plan } = started.at(-1)!.input;
  const partOf = (machine: string, id: string, pauses: boolean): ReadonlyArray<FamilyMoveJob> => [
    {
      plan,
      startedAt: "2026-06-20T00:00:00.000Z",
      paused: false,
      ...(pauses ? { pauses } : {}),
      threads: [{ threadId: ref(machine, id).threadId, state: "finishing" }],
    },
  ];
  registry.set(jobsAtom, {
    [LAPTOP]: partOf(LAPTOP, "Payment form", true),
    [MINI]: partOf(MINI, "iOS build", false),
  });
  session.askCut(registry, true);
  expect(say(view("progress").confirm!.title)).toBe("Stop 1 running turn?");
  expect(cut).toEqual([]);
  session.askCut(registry, false);
  expect(view("progress").confirm).toBeNull();
  session.askCut(registry, true);
  await session.cut(registry);
  expect(cut).toEqual([LAPTOP]);
  expect(view("progress").confirm).toBeNull();

  // The turn ends while the user is asked. When another one starts, they are not asked by themselves.
  session.askCut(registry, true);
  expect(view("progress").confirm).not.toBeNull();
  const working = registry.get(jobsAtom);
  registry.set(jobsAtom, {
    ...working,
    [LAPTOP]: working[LAPTOP]!.map((job) => ({
      ...job,
      threads: job.threads.map((thread) => ({ ...thread, state: "waiting" as const })),
    })),
  });
  expect(view("progress").confirm).toBeNull();
  registry.set(jobsAtom, working);
  expect(view("progress").confirm).toBeNull();
  session.askCut(registry, true);
  expect(view("progress").confirm).not.toBeNull();
});

/** Machines this app was never connected to. */
const ATTIC = "Attic";
const CELLAR = "Cellar";
const unseen = (
  machine: string,
  id: string,
  parent: ReturnType<typeof ref>,
  over: Partial<FamilyMoveElsewhere["threads"][number]> = {},
): FamilyMoveElsewhere["threads"][number] => ({
  ...ref(machine, id),
  parent,
  title: id,
  machine,
  isLead: false,
  linked: true,
  ...over,
});
const nothing: FamilyMoveElsewhere = { threads: [], answered: [], unasked: [] };
const allSay = (says: Record<string, Partial<FamilyMoveElsewhere>>) =>
  Object.fromEntries(
    Object.values(family())
      .flat()
      .map(({ id }) => [id, { ...nothing, ...says[id] }]),
  );

it("shows the threads on machines it never saw, which stay, and says why", async () => {
  const { registry, session, view, goes, machinesAtom, jobsAtom, started } = openDialog(
    {},
    {},
    WORKSHOP,
    allSay({
      "Release 4.2": {
        threads: [
          unseen(ATTIC, "Store texts", root),
          unseen(CELLAR, "nameless", root, { title: "", machine: "", linked: false }),
        ],
        answered: [EnvironmentId.make(ATTIC)],
        unasked: [{ environmentId: EnvironmentId.make(CELLAR), machine: CELLAR }],
      },
      "iOS build": {
        threads: [unseen(ATTIC, "Screenshots", ref(MINI, "iOS build"))],
        answered: [EnvironmentId.make(ATTIC)],
      },
    }),
  );
  const rowOf = (title: string) => {
    const row = view("choose").rows.find((one) => say(one.title) === title)!;
    return { depth: row.depth, to: row.to, lines: row.lines.map(say), label: say(row.label) };
  };
  expect(rowOf("Store texts")).toEqual({
    depth: 1,
    to: null,
    lines: ["Can’t move. This app is not connected to Attic."],
    label: "Store texts. Stays on Attic. Can’t move. This app is not connected to Attic.",
  });
  expect(rowOf("Screenshots").depth).toBe(2);
  expect(rowOf("Thread without a known title")).toMatchObject({
    lines: [
      "Can’t move. This app is not connected to its machine.",
      "Its machine has not confirmed that it still belongs here.",
      "Its link to Release 4.2 may not be updated, because Laptop can’t change anything on its machine.",
    ],
    label: expect.stringContaining("Stays on another machine"),
  });
  expect(view("choose").choices.map(({ count }) => say(count!))).toEqual([
    "1 thread",
    "5 threads",
    "8 of 11 threads",
    "5 of 11 threads",
  ]);
  expect(view("choose").changed).toBeNull();
  expect(view("choose").notes.map(say)).toContain(
    "There may be more threads on Cellar, which this app can’t see.",
  );
  session.setChoice(registry, "own");
  expect(view("choose").rows.find(({ title }) => title === "Store texts")!.check).toEqual({
    checked: false,
    disabled: true,
  });

  // Below one of them is a thread that this app does see. It can go, also before it has begun.
  registry.set(machinesAtom, {
    ...family(),
    [MINI]: [...family()[MINI], shell("Translations", sentBy(ATTIC, "Store texts"))],
  });
  session.setChoice(registry, "everywhere");
  expect(rowOf("Translations")).toMatchObject({ depth: 2, to: WORKSHOP });
  expect(goes()).toHaveLength(9);
  await session.start(registry);
  const { plan } = started[0]!.input;
  expect(plan.threads.find(({ threadId }) => threadId === "Store texts")).toMatchObject({
    moves: false,
  });
  registry.set(jobsAtom, { [LAPTOP]: [jobOf(plan, () => "waiting")] });
  expect(
    view("progress")
      .rows.filter(({ title }) => title === "Translations" || title === "Store texts")
      .map(({ label }) => say(label)),
  ).toEqual(["Store texts. Stays on Attic", "Translations. Not started on Mac mini"]);
});

it("believes a machine that was asked about its own threads, not an old record of them", () => {
  const left = shell("Receipt texts", {
    ...below("Release 4.2"),
    handoff: { state: "departed", handoffId: "h", label: ATTIC, ...ref(ATTIC, "new") },
  });
  const places = placesOf({ [LAPTOP]: [lead("Release 4.2"), left] });
  const titles = (answered: ReadonlyArray<string>) =>
    familyTree(
      places,
      root,
      [],
      new Map([
        [threadKey(root), { threads: [], answered: answered.map((id) => EnvironmentId.make(id)) }],
      ]),
    ).map(({ title, machine }) => [title, machine]);
  expect(titles([])).toEqual([
    ["Release 4.2", LAPTOP],
    ["Receipt texts", ATTIC],
  ]);
  expect(titles([ATTIC])).toEqual([["Release 4.2", LAPTOP]]);
});

it("calls no thread new that is only an old record, nor what is below it", async () => {
  const { registry, session, view, machinesAtom, jobsAtom, started } = openDialog(
    {},
    {},
    WORKSHOP,
    allSay({ "Release 4.2": { answered: [EnvironmentId.make(ATTIC)] } }),
  );
  const left = shell("Receipt texts", {
    ...below("Release 4.2"),
    handoff: { state: "departed", handoffId: "h", label: ATTIC, ...ref(ATTIC, "archived there") },
  });
  registry.set(machinesAtom, {
    ...family(),
    [LAPTOP]: [...family()[LAPTOP], left],
    [MINI]: [...family()[MINI], shell("Lone", sentBy(ATTIC, "archived there"))],
  });
  const titles = (kind: "choose" | "progress") => view(kind).rows.map(({ title }) => say(title));
  const chosen = titles("choose");
  expect(chosen).not.toContain("Receipt texts");
  await session.start(registry);
  const job = jobOf(started[0]!.input.plan, () => "waiting");
  const threads = job.threads.map(({ threadId, state }) => ({ threadId, state }));
  registry.set(jobsAtom, { [LAPTOP]: [{ ...job, threads }] });
  expect(titles("progress")).toEqual(chosen);
});

it("finds the parent of a thread that still names the place its parent left", () => {
  const OLD = "Old laptop";
  const titlesOf = (child: OrchestrationV2ThreadShell) =>
    familyTree(
      placesOf({
        [LAPTOP]: [lead("Release 4.2", { movedFrom: ref(OLD, "before") })],
        [MINI]: [child],
      }),
      root,
      [],
      new Map([
        [
          threadKey(root),
          { threads: [unseen(MINI, "Child", root)], answered: [EnvironmentId.make(MINI)] },
        ],
      ]),
    ).map(({ title }) => title);
  const both = ["Release 4.2", "Child"];
  expect(titlesOf(shell("Child", sentBy(OLD, "before")))).toEqual(both);
  expect(titlesOf(shell("Child", { tags: [ledByTag("before")] }))).toEqual(both);
  // One that names no parent has none, whatever a server remembers.
  expect(titlesOf(shell("Child"))).toEqual(both.slice(0, 1));
});

it("says which thread is missing though its own machine denies that it is below", () => {
  const lostOf = (over: Partial<OrchestrationV2ThreadShell>) =>
    familyTree(
      placesOf({ [LAPTOP]: [lead("Release 4.2"), lead("Other")], [MINI]: [shell("Child", over)] }),
      root,
      [{ remoteChild: { ...ref(MINI, "Child"), label: MINI } } as OrchestrationV2Subagent],
      new Map([[threadKey(root), { threads: [], answered: [EnvironmentId.make(MINI)] }]]),
    )[0]?.lost;
  expect(lostOf(sentBy(LAPTOP, "nobody"))).toEqual(["Child"]);
  // The user gave it another parent, or none, or put it away.
  expect(lostOf(sentBy(LAPTOP, "Other"))).toBeUndefined();
  expect(lostOf({})).toBeUndefined();
  expect(
    lostOf({ ...sentBy(LAPTOP, "nobody"), archivedAt: v2ThreadShell.createdAt }),
  ).toBeUndefined();
});

it("says which thread is missing because it names a place that nobody sees", () => {
  const lostWith = (over: Partial<OrchestrationV2ThreadShell>) => {
    const { view } = openDialog(
      {},
      {},
      WORKSHOP,
      allSay({ "Release 4.2": { threads: [unseen(MINI, "Child", root)] } }),
      {
        ...family(),
        [LAPTOP]: [...family()[LAPTOP], lead("Other")],
        [MINI]: [...family()[MINI], shell("Child", over)],
      },
    );
    const { rows, notes } = view("choose");
    expect(rows.map(({ title }) => say(title))).not.toContain("Child");
    return notes.map(say).filter((note) => note.startsWith("Not shown"));
  };
  const note =
    "Not shown: Child. The link to the parent thread is outdated there, or names a machine this app can’t see.";
  // Its parent moved twice, and this app sees only where it is now.
  expect(lostWith(sentBy("Old laptop", "before"))).toEqual([note]);
  expect(lostWith({ tags: [ledByTag("before")] })).toEqual([note]);
  // The user gave it another parent, or none.
  expect(lostWith(sentBy(LAPTOP, "Other"))).toEqual([]);
  expect(lostWith({})).toEqual([]);
});

it("says where a copy went once nothing in it asks or runs", () => {
  const handoff = { state: "departed", handoffId: "h", label: ATTIC, ...ref(ATTIC, "x") } as const;
  expect(say(movedStatusLabel({ handoff }, "ready")!)).toBe(`Moved to ${ATTIC}`);
  expect(movedStatusLabel({ handoff }, "failed")).not.toBeNull();
  expect(movedStatusLabel({ handoff }, "input")).toBeNull();
  expect(movedStatusLabel({ handoff }, "working")).toBeNull();
  expect(movedStatusLabel({ handoff: null }, "ready")).toBeNull();
});

it("places a lead under one this app does not see, which it names by its tag alone", () => {
  const CHAIN = [
    unseen(ATTIC, "Middle", root),
    unseen(MINI, "Low", ref(ATTIC, "Middle")),
    unseen(CELLAR, "Lower", ref(MINI, "Low")),
    unseen(WORKSHOP, "Lowest", ref(CELLAR, "Lower")),
  ];
  const titlesOf = (
    threads: ReadonlyArray<FamilyMoveElsewhere["threads"][number]>,
    tag = ledByTag("Middle"),
  ) =>
    familyTree(
      placesOf({
        [LAPTOP]: [lead("Release 4.2")],
        [WORKSHOP]: [lead("Lowest", { tags: [ledByTag("Lower")] })],
        [MINI]: [lead("Low", { tags: [tag] })],
      }),
      root,
      [],
      new Map([
        [
          threadKey(root),
          {
            threads,
            answered: [ATTIC, MINI, CELLAR, WORKSHOP].map((id) => EnvironmentId.make(id)),
          },
        ],
      ]),
    ).map(({ title, depth }) => [depth, title]);
  const all = [
    [0, "Release 4.2"],
    [1, "Middle"],
    [2, "Low"],
    [3, "Lower"],
    [4, "Lowest"],
  ];
  expect(titlesOf(CHAIN)).toEqual(all);
  expect(titlesOf(CHAIN.toReversed())).toEqual(all);
  // The lead it had before is not its lead.
  expect(titlesOf(CHAIN, wasLedByTag(ledByTag("Middle")))).toEqual(all.slice(0, 2));
  // The tag names no machine, so of two leads with that id it is under neither.
  const twice = titlesOf([...CHAIN, unseen(CELLAR, "Middle", root)]);
  expect(twice).toEqual([...all.slice(0, 2), all[1]]);
});

it("leaves a thread with its lead, whatever lead it had before", () => {
  const threads = [
    lead("Release 4.2"),
    lead("Other"),
    shell("Child", { ...sentBy(LAPTOP, "Other"), tags: [wasLedByTag(ledByTag("Release 4.2"))] }),
  ];
  const titles = (id: string) =>
    familyTree(placesOf({ [LAPTOP]: threads }), ref(LAPTOP, id)).map(({ title }) => title);
  expect(titles("Release 4.2")).toEqual(["Release 4.2"]);
  expect(titles("Other")).toEqual(["Other", "Child"]);
});

it("leaves a thread out that got another lead, whatever a server said before", () => {
  const withChild = (over: Partial<OrchestrationV2ThreadShell>): Machines => ({
    ...family(),
    [MINI]: [...family()[MINI], lead("Child", over)],
  });
  const under = (id: string) => withChild({ tags: [ledByTag(id)] });
  const open = (machines: Machines) => {
    const { registry, view, machinesAtom } = openDialog(
      {},
      {},
      WORKSHOP,
      allSay({
        "Release 4.2": {
          threads: [unseen(ATTIC, "Middle", root), unseen(MINI, "Child", ref(ATTIC, "Middle"))],
          answered: [EnvironmentId.make(ATTIC), EnvironmentId.make(MINI)],
        },
      }),
      machines,
    );
    return {
      titles: () => view("choose").rows.map(({ title }) => title),
      show: (next: Machines) => registry.set(machinesAtom, next),
    };
  };
  const { titles, show } = open(under("Middle"));
  expect(titles()).toContain("Child");
  show(under("Other lead"));
  expect(titles()).not.toContain("Child");
  // Also when it did so before the answer came, or before this app saw it.
  for (const other of [under("Other lead"), withChild(sentBy(ATTIC, "Other lead"))]) {
    expect(open(other).titles()).not.toContain("Child");
    const late = open(family());
    late.show(other);
    expect(late.titles()).not.toContain("Child");
  }
});

it("keeps what is below a lead that its own machine did not confirm, unless the user picks it", async () => {
  const machines = {
    ...family(),
    // On the lead's own machine, where the first choice would take it, and one below that.
    [LAPTOP]: [
      ...family()[LAPTOP],
      lead("Low", { tags: [ledByTag("Middle")] }),
      shell("Lower", below("Low")),
    ],
    [MINI]: [...family()[MINI], shell("Far low", sentBy(ATTIC, "Middle"))],
  };
  const openWith = (answered: ReadonlyArray<string>) =>
    openDialog(
      {},
      {},
      WORKSHOP,
      allSay({
        "Release 4.2": {
          threads: [
            unseen(ATTIC, "Middle", root, { isLead: true }),
            unseen(ATTIC, "Lowest", ref(LAPTOP, "Low")),
          ],
          answered: answered.map((id) => EnvironmentId.make(id)),
        },
      }),
      machines,
    );
  const { registry, session, view, goes, started } = openWith([]);
  const LOW = ["Low", "Lower", "Far low"];
  const going = (all: ReadonlyArray<string>) =>
    LOW.filter((title) => all.some((one) => one.startsWith(`${title}: `)));
  const countOf = (id: string) => say(view("choose").choices.find((one) => one.id === id)!.count!);
  const linesOf = (title: string) =>
    view("choose")
      .rows.find((row) => row.title === title)!
      .lines.map(say);
  const why = [
    "Attic has not confirmed that Middle still belongs here.",
    "So it stays unless you choose it.",
  ];
  for (const choice of ["machine", "everywhere", "own"] as const) {
    session.setChoice(registry, choice);
    expect(going(goes())).toEqual([]);
    expect(linesOf("Low")).toEqual(why);
    expect(linesOf("Lower")).toEqual(why);
  }
  expect(linesOf("Middle")).toEqual([
    "Can’t move. This app is not connected to Attic.",
    "Attic has not confirmed that it still belongs here.",
  ]);
  expect([countOf("machine"), countOf("everywhere")]).toEqual([
    "5 of 7 threads",
    "8 of 13 threads",
  ]);
  session.setChoice(registry, "everywhere");
  const notes = view("choose").notes.map(say);
  expect(notes.join(" ")).not.toMatch(/still reports to|keep reporting/);
  expect(notes).toContain(
    "Workshop is not linked with Attic. Threads there that still belong here can report, but only while Laptop is on, and their lead cannot steer them.",
  );

  // Picked by the user it goes, and what is below it still waits to be picked.
  session.setChoice(registry, "own");
  session.toggle(registry, threadKey(ref(LAPTOP, "Low")));
  expect(going(goes())).toEqual(["Low"]);
  expect(linesOf("Low")).toEqual(why.slice(0, 1));
  expect(view("choose").notes.map(say).join(" ")).not.toContain("Lowest");
  await session.start(registry);
  const { threads } = started[0]!.input.plan;
  const planned = (title: string) => threads.find((one) => one.title === title);
  expect(planned("Low")).toMatchObject({ moves: true });
  expect(planned("Lower")).toMatchObject({ moves: false });
  expect(threads.filter(({ unconfirmed }) => unconfirmed).map(({ title }) => title)).toEqual([
    "Middle",
    "Lowest",
  ]);

  // Once its machine says that it is still there, they go as before.
  const sure = openWith([ATTIC]);
  sure.session.setChoice(sure.registry, "everywhere");
  expect(going(sure.goes())).toEqual(LOW);
  expect(sure.view("choose").notes.map(say)).toEqual(
    expect.arrayContaining([
      "Threads that stay keep reporting to their lead.",
      "Workshop is not linked with Attic. Threads there can still report, but only while Laptop is on, and their lead cannot steer them.",
    ]),
  );
});

it("asks only the parent's machine whether it can tell a thread that its parent moved", () => {
  const child = (linked: boolean) => ({
    threads: [unseen(ATTIC, "Store texts", root, { linked })],
    answered: [],
  });
  const linkedOf = (here: boolean) => {
    const says: ReadonlyArray<[string, ReturnType<typeof child>]> = [
      [threadKey(root), child(here)],
      [threadKey(ref(MINI, "iOS build")), child(!here)],
    ];
    return [says, says.toReversed()].map(
      (all) =>
        familyTree(placesOf(family()), root, [], new Map(all)).find(
          ({ title }) => title === "Store texts",
        )!.elsewhere!.linked,
    );
  };
  expect(linkedOf(true)).toEqual([true, true]);
  expect(linkedOf(false)).toEqual([false, false]);
});

it("opens for every lead, as only a server may know of its threads", () => {
  const { registry, moves, machinesAtom } = openDialog();
  registry.set(machinesAtom, { [LAPTOP]: [lead("Alone"), shell("Single")] });
  const hasFamily = (id: string) =>
    registry.get(moves.hasFamilyAtom(JSON.stringify(ref(LAPTOP, id))));
  expect([hasFamily("Alone"), hasFamily("Single")]).toEqual([true, false]);
});

it("says who is still asked, and lets the lead go alone meanwhile", () => {
  const { registry, session, view, slowAtom } = openDialog({}, {}, WORKSHOP, allSay({}));
  const asking = "Still asking Mac mini about the threads there…";
  const now = () => {
    const { action, notes } = view("choose");
    return { enabled: action.enabled, says: notes.map(say).includes(asking) };
  };
  registry.set(slowAtom, MINI);
  expect(now()).toEqual({ enabled: false, says: true });
  session.setChoice(registry, "thread");
  expect(now()).toEqual({ enabled: true, says: true });
  registry.set(slowAtom, LAPTOP);
  expect(view("choose").action.enabled).toBe(false);
  registry.set(slowAtom, "");
  session.setChoice(registry, "machine");
  expect(now()).toEqual({ enabled: true, says: false });
});

it("calls no thread new that a server had named before its machine connected", () => {
  const { registry, view, machinesAtom, offAtom } = openDialog(
    {},
    {},
    MINI,
    allSay({ "Release 4.2": { threads: [unseen(WORKSHOP, "Store texts", root)] } }),
  );
  registry.set(offAtom, WORKSHOP);
  const rowOf = () => view("choose").rows.find(({ title }) => title === "Store texts");
  expect(rowOf()).toMatchObject({ to: null, isNew: false });
  registry.set(machinesAtom, {
    ...family(),
    [WORKSHOP]: [shell("Store texts", sentBy(LAPTOP, "Release 4.2"))],
  });
  registry.set(offAtom, "");
  expect(rowOf()).toMatchObject({ isNew: false });
  expect(view("choose").changed).toBeNull();
});

it("says that threads may be missing when a server is too old to name them", () => {
  const { view } = openDialog();
  expect(view("choose").notes.map(say)).toContain(
    "There may be more threads on other machines. To see them here, update T3 Code on Laptop, Mac mini.",
  );
  const current = openDialog({}, {}, WORKSHOP, allSay({}));
  expect(
    current
      .view("choose")
      .notes.map(say)
      .filter((note) => note.startsWith("There may")),
  ).toEqual([]);
});

it("says what changed while it is open, and sends exactly what it shows", async () => {
  const { registry, session, view, machinesAtom, started } = openDialog();
  expect(view("choose").changed).toBeNull();
  const all = family();
  registry.set(machinesAtom, {
    ...all,
    [LAPTOP]: [
      ...all[LAPTOP].filter(({ title }) => title !== "Receipt emails"),
      shell("Refunds", below("Checkout rewrite")),
    ],
  });
  const { changed, rows, action } = view("choose");
  expect(say(changed!)).toBe(
    "The threads changed since you opened this. 1 is new. No longer here: Receipt emails.",
  );
  expect(rows.find(({ title }) => title === "Refunds")).toMatchObject({ isNew: true });
  expect(say(action.label)).toBe("Move 5 threads to Workshop");

  await session.start(registry);
  // Every machine of the tree looks first, then those begin that have something to move.
  expect(started.map(({ environmentId, input }) => [environmentId, input.check])).toEqual([
    [LAPTOP, true],
    [MINI, true],
    [LAPTOP, false],
  ]);
  const { plan } = started[0]!.input;
  expect(plan.threads.filter(({ moves }) => moves).map(({ title }) => title)).toEqual(
    rows.filter(({ to }) => to !== null).map(({ title }) => title),
  );
  expect(plan.threads).toHaveLength(rows.length);
});

it("begins nowhere when one machine sees another tree", async () => {
  const { registry, session, view, started, refusing } = openDialog();
  refusing.machine = MINI;
  await session.start(registry);
  expect(started.every(({ input }) => input.check)).toBe(true);
  expect(say(view("choose").error!)).toContain("nothing has started");
});

/** A running move, with how far each thread of the laptop is. */
const progressOf = (
  states: Record<string, FamilyMoveThreadState["state"]>,
  {
    paused = false,
    pauses = true,
    isAsking = false,
    asks,
    connected = true,
    mayBeThere,
    picked,
    since,
  }: {
    readonly paused?: boolean;
    readonly pauses?: boolean;
    readonly isAsking?: boolean;
    /** A thread whose turn waits for the user. */
    readonly asks?: string;
    readonly connected?: boolean;
    readonly mayBeThere?: string;
    /** What moves, when that is not everything on the laptop. */
    readonly picked?: ReadonlyArray<string>;
    /** What a machine lists by now, if not the same as at the start. */
    readonly since?: Machines;
  } = {},
) => {
  const all = family();
  const machines: Machines = {
    ...all,
    [LAPTOP]: all[LAPTOP].map((one) =>
      one.title === asks
        ? {
            ...one,
            pendingRuntimeRequest: {} as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
          }
        : one,
    ),
  };
  const nodes = familyTree(placesOf(machines), root);
  const plan: FamilyMovePlan = {
    id: "move",
    root,
    destination: { environmentId: EnvironmentId.make(WORKSHOP), label: WORKSHOP },
    choice: "machine",
    threads: nodes.map((node) => ({
      ...node.ref,
      title: node.title,
      machine: node.machine,
      parent: node.parent,
      pointer: node.pointer,
      isLead: node.isLead,
      moves: picked?.includes(node.title) ?? node.machine === LAPTOP,
    })),
  };
  const job: FamilyMoveJob = {
    plan,
    startedAt: "2026-06-20T00:00:00.000Z",
    paused,
    ...(pauses ? { pauses } : {}),
    threads: Object.entries(states).map(([id, state]) => ({
      threadId: ThreadId.make(id),
      state,
      ...(state === "failed" ? { error: "/home/a/app is not a git checkout with a commit." } : {}),
      ...(mayBeThere === id ? { mayBeThere: true } : {}),
    })),
  };
  const move = familyMoveOf(new Map([[EnvironmentId.make(LAPTOP), [job]]]), root)!;
  const view = familyProgress({
    move,
    nodes: since === undefined ? nodes : familyTree(placesOf({ ...machines, ...since }), root),
    isConnected: () => connected,
    now: DateTime.toEpochMillis(v2Now) + 72 * 60_000,
    error: null,
    isAsking,
  });
  return {
    view,
    status: Object.fromEntries(
      view.rows.map(({ title, status }) => [title, status === null ? null : say(status)]),
    ),
  };
};

it("shows who still works while the others are paused, and what stopping either way means", () => {
  const states = {
    "Release 4.2": "waiting",
    "Checkout rewrite": "waiting",
    "Payment form": "finishing",
    "Receipt emails": "waiting",
    "Changelog and docs": "waiting",
  } as const;
  const { view, status } = progressOf(states);
  expect(say(view.title)).toBe("Moving Release 4.2 to Workshop");
  expect(say(view.count)).toBe("Finishing up: 1 of 5 still at work");
  expect(say(view.sentence!)).toBe(
    "Waiting for Payment form to finish its turn. Meanwhile the threads that move start no new one. New messages wait and move along.",
  );
  expect(status).toMatchObject({
    "Release 4.2": "Paused until the others are done",
    "Checkout rewrite": "Paused until the others are done",
    "Payment form": "Working for 1h 12m",
  });
  expect(say(view.footnote!)).toBe(
    "If you stop, the 5 threads that have not moved stay where they are. Messages that waited start then, except those on hold.",
  );
  expect(say(view.cut!)).toBe("Stop turns and move now");
  expect(view.confirm).toBeNull();
  const { confirm } = progressOf(states, { isAsking: true }).view;
  expect(say(confirm!.title)).toBe("Stop 1 running turn?");
  expect(say(confirm!.text)).toMatch(/^Payment form: what the agent is in the middle of is lost/);

  const asking = progressOf(states, { asks: "Payment form" });
  expect(asking.status["Payment form"]).toBe("Waits for your answer");
  expect(asking.view.rows.find(({ title }) => title === "Payment form")!.lines.map(say)).toEqual([
    "The move waits until you answer in this thread.",
  ]);

  // Nothing to end once all are quiet, or where this app does not reach the machine.
  const moving = progressOf(
    { ...states, "Payment form": "moved", "Receipt emails": "moving" },
    { isAsking: true },
  );
  expect(say(moving.view.count)).toBe("Moving: 1 of 5 moved");
  expect(moving.status["Release 4.2"]).toBe("Moves soon");
  expect([moving.view.cut, moving.view.confirm]).toEqual([null, null]);
  expect(progressOf(states, { connected: false }).view.cut).toBeNull();
});

it("shows a thread once while it arrives, and still names one that is new", () => {
  const { view } = progressOf(
    { "Release 4.2": "waiting", "Checkout rewrite": "waiting", "Receipt emails": "moving" },
    {
      since: {
        [WORKSHOP]: [
          shell("arrived", {
            ...sentBy(LAPTOP, "Checkout rewrite"),
            title: "Receipt emails",
            movedFrom: ref(LAPTOP, "Receipt emails"),
          }),
          shell("Refunds", sentBy(LAPTOP, "Checkout rewrite")),
        ],
      },
    },
  );
  const linesOf = (name: string) =>
    view.rows.filter(({ title }) => title === name).map(({ lines }) => lines.map(say));
  expect(linesOf("Receipt emails")).toEqual([[]]);
  expect(linesOf("Refunds")).toEqual([["New since the start, so it is not part of this move."]]);
});

it("promises no pause where the server is too old for one", () => {
  const { view, status } = progressOf(
    {
      "Release 4.2": "waiting",
      "Checkout rewrite": "waiting",
      "Payment form": "finishing",
      "Receipt emails": "moved",
      "Changelog and docs": "moved",
    },
    { pauses: false, isAsking: true },
  );
  expect([view.cut, view.confirm]).toEqual([null, null]);
  expect(say(view.count)).toBe("Moving: 2 of 5 moved");
  expect(say(view.sentence!)).toBe(
    "Waiting for Payment form to finish its turn. New messages to it wait and move with it.",
  );
  expect(status).toEqual({
    "Release 4.2": "Moves after Checkout rewrite",
    "Checkout rewrite": "Moves after Payment form",
    "Payment form": "Working for 1h 12m",
    "Receipt emails": "Moved to Workshop",
    "Changelog and docs": "Moved to Workshop",
    "iOS build": null,
    "Signing setup": null,
    "TestFlight upload": null,
  });
  expect(say(view.stop!)).toBe("Stop, keep 3 on Laptop");
  expect(say(view.footnote!)).toBe(
    "If you stop, the 3 threads that have not moved stay where they are. What has moved stays on Workshop and still reports to its lead.",
  );
});

it("says when the other machine is off, and offers a failed thread again", () => {
  const off = progressOf(
    {
      "Release 4.2": "waiting",
      "Checkout rewrite": "waiting",
      "Payment form": "moving",
      "Receipt emails": "moved",
      "Changelog and docs": "moved",
    },
    { paused: true, mayBeThere: "Payment form" },
  );
  expect(say(off.view.alert!.title)).toBe("Workshop is not answering");
  expect(off.status["Payment form"]).toBe("Paused until Workshop answers");
  expect(off.status["Checkout rewrite"]).toBe("Keeps working on Laptop");
  expect(say(off.view.stop!)).toBe("Stop, keep 2 on Laptop");
  expect(say(off.view.footnote!)).toContain("may already be on Workshop");

  const { view } = progressOf({
    "Release 4.2": "moved",
    "Checkout rewrite": "moved",
    "Payment form": "failed",
    "Receipt emails": "moved",
    "Changelog and docs": "moved",
  });
  const failed = view.rows.find(({ title }) => title === "Payment form")!;
  expect(failed.canRetry).toBe(true);
  expect(failed.lines.map(say)).toEqual([
    "Its folder is not a Git repository, or has no commit yet.",
  ]);
  expect(say(view.title)).toBe("Partly moved to Workshop");
  expect(view.stop).toBeNull();
  expect(say(view.again!)).toBe("Choose again");

  const cutOff = progressOf({ "Receipt emails": "moved" }, { connected: false });
  expect(say(cutOff.view.again!)).toBe("Choose again");
  expect(say(cutOff.view.footnote!)).toBe(
    "This app is not connected to Laptop. Threads there may still move to Workshop.",
  );
});

it.each<[title: string, ...states: ReadonlyArray<FamilyMoveThreadState["state"]>]>([
  ["Moving 2 threads to Workshop", "moved", "finishing"],
  ["Moved 2 threads to Workshop", "moved", "moved"],
  ["Moved 1 of 2 threads to Workshop", "moved", "failed"],
  ["Stopped moving 2 threads to Workshop", "moved", "stopped"],
  ["2 threads not moved to Workshop", "failed", "failed"],
  ["Moving 1 thread to Workshop", "waiting"],
])("says what moves when the lead stays: %s", (title, ...states) => {
  const picked = ["Receipt emails", "Payment form"].slice(0, states.length);
  const { view } = progressOf(Object.fromEntries(picked.map((name, at) => [name, states[at]!])), {
    picked,
  });
  expect(say(view.title)).toBe(title);
});

it("leads back to the choices when a machine never got its part, or has forgotten it", async () => {
  const { registry, session, view, machinesAtom, jobsAtom, started } = openDialog();
  session.setChoice(registry, "everywhere");
  await session.start(registry);
  const { plan } = started[0]!.input;
  const partOf = (state: FamilyMoveThreadState["state"]): FamilyMoveJob => ({
    plan,
    startedAt: "2026-06-20T00:00:00.000Z",
    paused: false,
    threads: plan.threads
      .filter(({ environmentId }) => environmentId === MINI)
      .map(({ threadId }) => ({ threadId, state })),
  });
  registry.set(jobsAtom, { [MINI]: [partOf("moving")] });
  expect(say(view("progress").start!)).toBe("Start on Laptop");
  expect(view("progress").again).toBeNull();
  registry.set(jobsAtom, { [MINI]: [partOf("moved")] });
  expect(say(view("progress").start!)).toBe("Start on Laptop");
  expect(say(view("progress").again!)).toBe("Choose again");
  // What is no longer there cannot start there.
  const all = family();
  const there = { ...ref(WORKSHOP, "new"), handoffId: "h", label: WORKSHOP };
  registry.set(machinesAtom, {
    ...all,
    [LAPTOP]: [{ ...all[LAPTOP][0]!, handoff: { ...there, state: "departed" } }],
    [WORKSHOP]: [lead("new", { movedFrom: root })],
  });
  expect(view("progress").start).toBeNull();

  registry.set(machinesAtom, family());
  session.chooseAgain(registry);
  const before = started.length;
  await session.start(registry);
  expect(started.slice(before).some(({ input }) => !input.check)).toBe(true);
});

/** What a machine says about its part. */
const jobOf = (
  plan: FamilyMovePlan,
  stateOf: (title: string) => FamilyMoveThreadState["state"],
  second = 5,
): FamilyMoveJob => ({
  plan,
  startedAt: `2026-06-20T00:00:0${second}.000Z`,
  paused: false,
  threads: plan.threads
    .filter(({ moves }) => moves)
    .map(({ threadId, title }) => ({
      threadId,
      state: stateOf(title),
      ...(title === "Release 4.2" ? { to: ref(WORKSHOP, "new") } : {}),
    })),
});
/** The lead is on the other machine, and one thread is still here. */
const leadMoved = (): Machines => ({
  [LAPTOP]: [
    lead("Release 4.2", {
      handoff: { state: "departed", handoffId: "h", label: WORKSHOP, ...ref(WORKSHOP, "new") },
    }),
    shell("Payment form", sentBy(WORKSHOP, "new")),
  ],
  [WORKSHOP]: [
    lead("new", { title: "Release 4.2", movedFrom: root }),
    lead("Checkout rewrite", { tags: [ledByTag("new")] }),
  ],
});

it("shows the next move too, once the lead is on the other machine", async () => {
  const { registry, later, session, view, goes, machinesAtom, jobsAtom, started } = openDialog();
  await session.start(registry);
  const first = jobOf(started.at(-1)!.input.plan, (title) =>
    title === "Payment form" ? "failed" : "moved",
  );
  const older = jobOf({ ...first.plan, id: "older" }, () => "failed", 1);
  registry.set(jobsAtom, { [LAPTOP]: [older, first] });
  registry.set(machinesAtom, leadMoved());
  later();
  expect(say(view("progress").title)).toBe("Partly moved to Workshop");
  session.chooseAgain(registry);
  later();
  expect(goes()).toEqual(["Payment form: Laptop to Workshop"]);

  await session.start(registry);
  const second = started.at(-1)!.input.plan;
  // The clock of the first one's machine runs ahead.
  registry.set(jobsAtom, { [LAPTOP]: [older, first, jobOf(second, () => "moving", 3)] });
  later();
  expect(say(view("progress").title)).toBe("Moving 1 thread to Workshop");

  registry.set(jobsAtom, { [LAPTOP]: [older, first, jobOf(second, () => "failed", 3)] });
  later();
  session.chooseAgain(registry);
  later();
  expect(goes()).toEqual(["Payment form: Laptop to Workshop"]);
  // Until the third is known, neither move the user left comes back.
  await session.start(registry);
  later();
  view("choose");
});

it.each([
  ["on its machine", family, WORKSHOP, ["Payment form", "Receipt emails"]],
  ["on another one", leadMoved, MINI, ["Payment form"]],
])(
  "offers what failed of a hand-picked move again, and nothing else, with the lead %s",
  async (_where, machines, destination, wanted) => {
    const { registry, later, session, view, goes, machinesAtom, jobsAtom, started } = openDialog();
    registry.set(machinesAtom, machines());
    session.setDestination(registry, EnvironmentId.make(destination));
    session.setChoice(registry, "own");
    for (const { key, title, check } of view("choose").rows)
      if (check!.checked !== wanted.includes(say(title))) session.toggle(registry, key);
    const picked = wanted.map((title) => `${title}: ${LAPTOP} to ${destination}`);
    expect(goes()).toEqual(picked);

    await session.start(registry);
    registry.set(jobsAtom, { [LAPTOP]: [jobOf(started.at(-1)!.input.plan, () => "failed")] });
    later();
    view("progress");
    session.chooseAgain(registry);
    later();
    expect(goes()).toEqual(picked);
  },
);

it("says that the machine an agent named is not linked, and leaves the choice to the user", () => {
  const { registry, session, view } = openDialog({}, {}, "Old laptop");
  const { destination, destinations, choices, error, action } = view("choose");
  expect(destination).toBeNull();
  expect(choices.map(({ count }) => count)).toEqual([null, null, null, null]);
  expect(destinations).toHaveLength(2);
  expect(say(error!)).toBe("The machine chosen for this move is not linked. Choose another one.");
  expect(action.enabled).toBe(false);
  session.setDestination(registry, EnvironmentId.make(MINI));
  expect(view("choose")).toMatchObject({ destination: { label: MINI }, error: null });
});

it("stays with a move until the user leaves it, and with the machine they chose", async () => {
  const { registry, later, session, view, machinesAtom, jobsAtom, started } = openDialog();
  session.setDestination(registry, EnvironmentId.make(MINI));
  await session.start(registry);
  const { plan } = started[0]!.input;
  const show = (stateOf: (title: string) => FamilyMoveThreadState["state"]) =>
    registry.set(jobsAtom, {
      [LAPTOP]: [
        {
          plan,
          startedAt: "2026-06-20T00:00:00.000Z",
          paused: false,
          threads: plan.threads
            .filter(({ moves }) => moves)
            .map(({ threadId, title }) => ({ threadId, state: stateOf(title) })),
        },
      ],
    });
  show((title) => (title === "Receipt emails" ? "moving" : "waiting"));
  later();
  expect(say(view("progress").title)).toBe("Moving Release 4.2 to Mac mini");
  show((title) =>
    title === "Receipt emails" ? "moved" : title === "Payment form" ? "failed" : "stopped",
  );
  later();
  expect(say(view("progress").title)).toBe("Stopped moving to Mac mini");
  // The machine is gone for a moment.
  registry.set(jobsAtom, {});
  later();
  expect(say(view("progress").count)).toBe("1 of 5 moved");

  const all = family();
  registry.set(machinesAtom, {
    ...all,
    [LAPTOP]: all[LAPTOP].filter(({ title }) => title !== "Receipt emails"),
  });
  session.chooseAgain(registry);
  session.remember(registry, "choose");
  later();
  expect(view("choose")).toMatchObject({ destination: { label: MINI }, changed: null });
});

it("keeps what has moved while its machine is away", async () => {
  const { registry, later, session, view, machinesAtom, jobsAtom, offAtom, started } = openDialog();
  session.setChoice(registry, "everywhere");
  await session.start(registry);
  const { plan } = started[0]!.input;
  const partOf = (machine: string, state: FamilyMoveThreadState["state"]): FamilyMoveJob => {
    const job = jobOf(
      { ...plan, threads: plan.threads.filter((one) => one.environmentId === machine) },
      () => state,
    );
    return {
      ...job,
      plan,
      threads: job.threads.map((thread) =>
        state === "moved" ? { ...thread, to: ref(WORKSHOP, `new ${thread.threadId}`) } : thread,
      ),
    };
  };
  const all = family();
  registry.set(machinesAtom, {
    ...all,
    [WORKSHOP]: all[MINI].map((one) =>
      shell(`new ${one.id}`, {
        title: one.title,
        ...(one.id === "iOS build" ? sentBy(LAPTOP, "Release 4.2") : below("new iOS build")),
      }),
    ),
    [MINI]: [],
  });
  registry.set(jobsAtom, {
    [LAPTOP]: [partOf(LAPTOP, "waiting")],
    [MINI]: [partOf(MINI, "moved")],
  });
  later();
  const see = () => [say(view("progress").count), view("progress").rows.length];
  expect(see()).toEqual(["Moving: 3 of 8 moved", 8]);
  registry.set(offAtom, MINI);
  later();
  expect(see()).toEqual(["Moving: 3 of 8 moved", 8]);
});

it("keeps a move running while its machine is away, until that machine says how it is", async () => {
  const { registry, later, session, view, jobsAtom, offAtom, started } = openDialog();
  await session.start(registry);
  const job = (state: FamilyMoveThreadState["state"]) =>
    jobOf(started[0]!.input.plan, (title) => (title === "Receipt emails" ? "moved" : state));
  const see = (off: string, jobs: ReadonlyArray<FamilyMoveJob> | null) => {
    registry.set(offAtom, off);
    registry.set(jobsAtom, { [LAPTOP]: jobs });
    later();
    const { title, count, rows, stop, again, footnote } = view("progress");
    return {
      title: say(title),
      count: say(count),
      rows: rows.map(({ status }) => (status === null ? null : say(status))),
      stop: stop === null ? null : say(stop),
      again: again === null ? null : say(again),
      isAway: footnote !== null && say(footnote).includes("This app is not connected to Laptop."),
      retries: rows.filter(({ canRetry }) => canRetry).length,
    };
  };
  const running = see("", [job("waiting")]);
  expect(running).toMatchObject({
    title: "Moving Release 4.2 to Workshop",
    count: "Moving: 1 of 5 moved",
    stop: "Stop, keep 4 on Laptop",
    again: null,
    isAway: false,
  });
  // Nobody hears a press on "Stop" now.
  expect(see(LAPTOP, null)).toEqual({ ...running, stop: null, isAway: true });
  expect(see("", null)).toEqual(running);
  const over = see("", [job("failed")]);
  expect(over).toMatchObject({
    title: "Partly moved to Workshop",
    again: "Choose again",
    retries: 4,
  });
  // What was over stays so, without a "Try again" that cannot arrive.
  expect(see(LAPTOP, null)).toEqual({ ...over, retries: 0 });
  expect(see("", null)).toEqual(over);
});

it("lets a reopened dialog start again when a machine never comes back", async () => {
  const { registry, later, moves, close, session, view, jobsAtom, offAtom, started } = openDialog();
  session.setChoice(registry, "everywhere");
  await session.start(registry);
  const { plan } = started[0]!.input;
  const partOf = (machine: string, state: FamilyMoveThreadState["state"]) => ({
    ...jobOf(
      { ...plan, threads: plan.threads.filter((one) => one.environmentId === machine) },
      () => state,
    ),
    plan,
  });
  registry.set(jobsAtom, {
    [LAPTOP]: [partOf(LAPTOP, "waiting")],
    [MINI]: [partOf(MINI, "waiting")],
  });
  later();
  registry.set(offAtom, MINI);
  registry.set(jobsAtom, { [LAPTOP]: [partOf(LAPTOP, "stopped")], [MINI]: null });
  later();
  expect(say(view("progress").title)).toBe("Moving Release 4.2 to Workshop");
  close();
  later();

  const next = moves.open(root);
  registry.mount(next.viewAtom);
  later();
  const progress = registry.get(next.viewAtom);
  if (progress.kind !== "progress") throw new Error(progress.kind);
  expect(say(progress.title)).toBe("Stopped moving to Workshop");
  expect(say(progress.again!)).toBe("Choose again");
  expect(say(progress.footnote!)).toContain("This app is not connected to Mac mini.");
  next.chooseAgain(registry);
  later();
  expect(registry.get(next.viewAtom).kind).toBe("choose");
  await next.start(registry);
  const second = started.at(-1)!.input;
  expect(second.check).toBe(false);
  registry.set(jobsAtom, {
    [LAPTOP]: [partOf(LAPTOP, "stopped"), jobOf(second.plan, () => "waiting", 6)],
    [MINI]: null,
  });
  later();
  expect(registry.get(next.viewAtom)).toMatchObject({ kind: "progress", total: 5, again: null });
});

it("comes back to a move whose machine was away while a newer one was over", async () => {
  const { registry, later, session, view, jobsAtom, offAtom, started } = openDialog();
  session.setChoice(registry, "everywhere");
  await session.start(registry);
  const { plan } = started[0]!.input;
  const newer = jobOf(plan, () => "failed", 5);
  const threads = plan.threads.map((one) => ({ ...one, moves: one.environmentId === MINI }));
  const older = jobOf({ ...plan, id: "older", threads }, () => "waiting", 1);
  registry.set(jobsAtom, { [LAPTOP]: [newer], [MINI]: [older] });
  later();
  expect(say(view("progress").title)).toBe("Moving 3 threads to Workshop");
  registry.set(offAtom, MINI);
  registry.set(jobsAtom, { [LAPTOP]: [newer], [MINI]: null });
  later();
  session.chooseAgain(registry);
  later();
  expect(say(view("progress").title)).toBe("Moving 3 threads to Workshop");
  registry.set(offAtom, "");
  later();
  registry.set(jobsAtom, { [LAPTOP]: [newer], [MINI]: [older] });
  later();
  expect(say(view("progress").title)).toBe("Moving 3 threads to Workshop");
  expect(say(view("progress").stop!)).toBe("Stop, keep 3 on Mac mini");
});

it("shows a move that still runs before a newer one that is over", async () => {
  const { registry, later, session, view, goes, jobsAtom, started } = openDialog();
  await session.start(registry);
  const newer = jobOf(started[0]!.input.plan, () => "failed", 5);
  const older = (state: FamilyMoveThreadState["state"]) =>
    jobOf(
      { ...newer.plan, id: "older", destination: { ...newer.plan.destination, label: MINI } },
      () => state,
      1,
    );
  registry.set(jobsAtom, { [LAPTOP]: [older("waiting"), newer] });
  later();
  expect(say(view("progress").title)).toBe("Moving Release 4.2 to Mac mini");

  session.chooseAgain(registry);
  later();
  view("progress");

  // The move that just brought this thread here still runs, and is not left with those over.
  const arriving = (hasCome: boolean): FamilyMoveJob => {
    const { plan } = newer;
    const threads = plan.threads.flatMap((one) =>
      one.environmentId === MINI ? [{ ...one, moves: true }] : [],
    );
    return {
      ...older("waiting"),
      plan: { ...plan, id: "arriving", root: threads[0]!, threads },
      threads: threads.map(({ threadId }, index) =>
        hasCome && index === 1
          ? { threadId, state: "moved", to: root }
          : { threadId, state: "waiting" },
      ),
    };
  };
  registry.set(jobsAtom, { [LAPTOP]: [older("failed"), newer], [MINI]: [arriving(false)] });
  later();
  session.chooseAgain(registry);
  later();
  expect(goes()).toHaveLength(5);
  registry.set(jobsAtom, { [LAPTOP]: [older("failed"), newer], [MINI]: [arriving(true)] });
  later();
  view("progress");
});

it("forgets what an agent suggested once its dialog was open, even if only loading", () => {
  const { registry, moves, isAskingAtom } = openDialog();
  registry.set(isAskingAtom, true);
  moves.suggest(root, { destination: EnvironmentId.make(MINI), choice: "thread" });
  const first = moves.open(root);
  const close = registry.mount(first.viewAtom);
  expect(registry.get(first.viewAtom).kind).toBe("loading");
  first.remember(registry, "loading");
  close();

  registry.set(isAskingAtom, false);
  const second = moves.open(root);
  registry.mount(second.viewAtom);
  const view = registry.get(second.viewAtom);
  expect(view.kind === "choose" && view.choices.find(({ selected }) => selected)?.id).toBe(
    "machine",
  );
});

it("asks again whether a thread can move when the user chooses again", async () => {
  const obstacles: Record<string, FamilyMoveInspected["obstacle"]> = {
    "Receipt emails": { code: "folder" },
  };
  const { registry, later, session, goes, jobsAtom, asked, started } = openDialog(obstacles);
  expect(goes()).toHaveLength(4);
  await session.start(registry);
  registry.set(jobsAtom, { [LAPTOP]: [jobOf(started[0]!.input.plan, () => "failed")] });
  obstacles["Receipt emails"] = null;
  asked.length = 0;
  session.chooseAgain(registry);
  expect(goes()).toHaveLength(5);
  // Also once the first answers are forgotten, each of two machines gets its two questions once.
  await session.start(registry);
  registry.set(jobsAtom, { [LAPTOP]: [jobOf(started.at(-1)!.input.plan, () => "failed")] });
  later();
  asked.length = 0;
  session.chooseAgain(registry);
  expect(asked).toHaveLength(4);
});

it("says that a machine did not answer without its address", () => {
  const error =
    "Workshop did not answer at https://workshop.example.com. It may be offline or asleep, or its address may have changed, and the call did not run there.";
  expect(say(moveFailure(error, WORKSHOP))).toBe("Workshop did not answer");
  const [node] = familyTree(placesOf(family()), root);
  expect(
    say(familyObstacleLabel({ obstacle: "other", detail: error, node: node! }, WORKSHOP)!),
  ).toBe("Can’t move now. Workshop does not answer Laptop.");
});

it("starts a page at its top when a move ends, not when it goes on", () => {
  const all = (state: FamilyMoveThreadState["state"]) =>
    progressOf({
      "Release 4.2": state,
      "Checkout rewrite": state,
      "Payment form": state,
      "Receipt emails": state,
      "Changelog and docs": state,
    }).view;
  let shown = familyMovePage(null, { kind: "loading" });
  const pages = [all("waiting"), all("failed"), all("waiting"), all("moved"), all("moved")].map(
    (view) => (shown = familyMovePage(shown, view)).page,
  );
  expect(pages).toEqual([1, 2, 2, 3, 3]);
});
