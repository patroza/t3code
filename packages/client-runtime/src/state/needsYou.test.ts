import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import { userCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { ThreadCommandQueue } from "./threadCommandQueue.ts";
import { createLeadThreadAtoms } from "./leadThreads.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import type { PendingThreadRequests, ThreadPendingUserInput } from "./threadRequests.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const here = EnvironmentId.make("here");
const smart = EnvironmentId.make("smart");
type Shell = OrchestrationV2ThreadShell;
type Threads = Partial<Record<"here" | "smart", ReadonlyArray<Shell>>>;

const minute = (at: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 25, 12, at));
const thread = (id: string, over: Partial<Shell> = {}): Shell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  status: "completed",
  ...over,
});
const lead = (id: string, over: Partial<Shell> = {}) =>
  thread(id, { tags: [LEAD_THREAD_TAG], ...over });
const under = (parent: string): Partial<Shell> => ({
  creationSource: "mcp",
  lineage: {
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
    rootThreadId: ThreadId.make(parent),
  },
});
/** An `ask_user` card, put up at this minute. */
const asks = (at: number): Partial<Shell> => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(userCardId(`${at}`)),
    kind: "user_input",
    createdAt: minute(at),
    blocking: false,
  },
});
const blockedOn = (kind: "command" | "user_input", at: number): Partial<Shell> => ({
  activeRunId: RunId.make("run"),
  status: "waiting",
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`${kind}-${at}`),
    kind,
    createdAt: minute(at),
  },
});

const card = (requestId: string, at: number): ThreadPendingUserInput => ({
  requestId: RuntimeRequestId.make(requestId),
  createdAt: DateTime.formatIso(minute(at)),
  questions: [],
  responseCapability: "message",
  dismissible: true,
});
const NOTHING: PendingThreadRequests = { approvals: [], userInputs: [] };

/** What the thread's detail holds when it agrees with its row. */
const detailOf = ({ pendingRuntimeRequest: request }: Shell): PendingThreadRequests => {
  if (request === null) return NOTHING;
  const createdAt = DateTime.formatIso(request.createdAt);
  return request.kind === "user_input"
    ? { ...NOTHING, userCards: [{ ...card(request.id, 0), createdAt }] }
    : {
        ...NOTHING,
        approvals: [
          {
            requestId: request.id,
            requestKind: "command",
            createdAt,
            responseCapability: "live",
          },
        ],
      };
};

const open = (
  initial: Threads,
  options: {
    readonly offline?: boolean;
    readonly off?: boolean;
    readonly details?: Record<string, PendingThreadRequests | null>;
    readonly answered?: ReadonlyArray<string>;
  } = {},
) => {
  const environments = [here, smart];
  const rows = Atom.make(initial);
  const threadsOf = (threads: Threads, id: EnvironmentId) => threads[id as "here" | "smart"] ?? [];
  const snapshotAtom = Atom.family((id: EnvironmentId) =>
    Atom.make(
      (get) => ({ threads: threadsOf(get(rows), id) }) as unknown as OrchestrationV2ShellSnapshot,
    ),
  );
  const connectionPhaseAtom = Atom.family((id: EnvironmentId) =>
    Atom.make(options.offline === true && id === smart ? undefined : ("connected" as const)),
  );
  type ShellInput = Parameters<typeof createEnvironmentThreadShellAtoms>[0];
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map(environments.map((id) => [id, { enabled: true }])),
    }) as unknown as ShellInput["catalogValueAtom"],
    snapshotAtom,
    connectionPhaseAtom,
    shellStateAtom: (() => Atom.make(null)) as unknown as ShellInput["shellStateAtom"],
    threadFamilyAtom: (() => Atom.make(null)) as unknown as ShellInput["threadFamilyAtom"],
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const read = new Set<string>();
  type LeadInput = Parameters<typeof createLeadThreadAtoms>[1];
  const leads = createLeadThreadAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"]),
        Layer.succeed(ThreadCommandQueue, {} as ThreadCommandQueue["Service"]),
      ),
    ),
    {
      serverConfigsAtom: Atom.make(
        new Map(
          environments.map((id) => [
            id,
            {
              featureFlags: { leadThreads: options.off !== true },
              environment: { label: id },
            },
          ]),
        ),
      ) as unknown as LeadInput["serverConfigsAtom"],
      snapshotAtom,
      connectionPhaseAtom,
      descendantSubagentsAtom: shells.descendantSubagentsAtom,
      threadShellAtom: shells.quietThreadShellAtom,
      leadAsksAtom: shells.leadAsksAtom,
      workflowsLiveAcross: () => Atom.make([]),
      pendingRequestsAtom: (ref) =>
        Atom.make((get) => {
          read.add(ref.threadId);
          const detail = options.details?.[ref.threadId];
          if (detail !== undefined) return detail;
          const shell = threadsOf(get(rows), ref.environmentId).find(
            ({ id }) => id === ref.threadId,
          );
          return shell === undefined ? null : detailOf(shell);
        }),
      visibleTurnItemsAtom: () => Atom.make([]),
      structureValueAtom: (_ref, select) =>
        Atom.make(
          select({
            runs: [],
            messages: [],
            runtimeRequests: (options.answered ?? []).map((id) => ({ id, status: "resolved" })),
          } as never),
        ),
      scheduledTasksLive: () => Atom.make(AsyncResult.initial()),
      subagentsAtom: () => Atom.make({ subagents: [] }),
      linkedThreadViewAtom: () => Atom.make(AsyncResult.initial()),
    },
  );
  const registry = AtomRegistry.make();
  const list = () => registry.get(leads.needsYouAtom);
  return {
    read,
    list,
    count: () => registry.get(leads.needsYouCountAtom),
    place: (...about: Parameters<typeof leads.onlyPlaceAtom>) =>
      registry.get(leads.onlyPlaceAtom(...about)),
    onlyPlace: (id: string) =>
      registry.get(leads.onlyPlaceAtom({ environmentId: here, threadId: ThreadId.make(id) })),
    rows: () =>
      list().entries.map((entry) => [
        entry.lead?.title ?? null,
        entry.card.title,
        entry.card.machine,
      ]),
    leadCards: (id: string) =>
      registry.get(leads.cardsAtom({ environmentId: here, threadId: ThreadId.make(id) })),
    update: (threads: Threads) => registry.set(rows, threads),
  };
};

const several = {
  here: [
    lead("Checkout", asks(5)),
    thread("Shipping", under("Checkout")),
    thread("Rates", { ...under("Shipping"), ...asks(1) }),
    lead("Billing"),
    thread("Invoices", { ...under("Billing"), ...blockedOn("command", 3) }),
    thread("Quiet", under("Billing")),
    thread("On its own", asks(4)),
  ],
  smart: [
    thread("Install", {
      ...asks(2),
      delegatedFrom: { environmentId: here, threadId: ThreadId.make("Rates"), title: "Rates" },
    }),
  ],
};

it("lists what every lead and machine waits for, oldest first, each with its lead", () => {
  const app = open(several);
  expect(app.count()).toBe(5);
  // The count sits in every thread list, so it must not open a single thread.
  expect([...app.read]).toEqual([]);
  expect(app.rows()).toEqual([
    ["Checkout", "Rates", null],
    ["Checkout", "Install", "smart"],
    ["Billing", "Invoices", null],
    [null, "On its own", "here"],
    ["Checkout", "Checkout", null],
  ]);
  expect([...app.read].sort()).toEqual(["Checkout", "Install", "Invoices", "On its own", "Rates"]);
  expect(app.list().entries.findIndex(({ approval }) => approval !== null)).toBe(2);
});

it("takes an answered card off the list and off its lead together", () => {
  const app = open(several);
  expect(app.leadCards("Checkout")).toHaveLength(3);
  app.update({
    ...several,
    here: several.here.map((row) =>
      row.title === "Rates" ? { ...row, pendingRuntimeRequest: null } : row,
    ),
  });
  expect(app.count()).toBe(4);
  expect(app.rows().map(([, title]) => title)).not.toContain("Rates");
  expect(app.leadCards("Checkout")).toHaveLength(2);
});

it("drops an answered card before its row catches up", () => {
  const rows = { here: [lead("Lead"), thread("Child", { ...under("Lead"), ...asks(1) })] };
  const answered = open(rows, { details: { Child: NOTHING }, answered: [userCardId("1")] });
  expect(answered.rows()).toEqual([]);
  expect(answered.leadCards("Lead")).toEqual([]);
  // A request no client has a card for still gets a way to its thread.
  expect(open(rows, { details: { Child: NOTHING } }).rows()).toHaveLength(1);
  expect(open(rows, { details: { Child: null } }).list()).toEqual({ entries: [], loading: true });
});

it("shows every open card of a thread", () => {
  const details = { Lead: { ...NOTHING, userCards: [card("b", 2), card("a", 1)] } };
  const app = open({ here: [lead("Lead", asks(1))] }, { details });
  expect(app.list().entries.map((entry) => entry.card.id)).toEqual(["a", "b"]);
});

it("names the nearest of two leads", () => {
  const app = open({
    here: [
      lead("Outer"),
      lead("Inner", { tags: [LEAD_THREAD_TAG, ledByTag(ThreadId.make("Outer"))] }),
      thread("Child", { ...under("Inner"), ...asks(1) }),
    ],
  });
  expect(app.rows()).toEqual([["Inner", "Child", null]]);
});

it("leaves a question to the agent that started the thread, but never the user's card", () => {
  const parent = thread("Parent", { activeRunId: RunId.make("run"), status: "running" });
  const child = (over: Partial<Shell>) => thread("Child", { ...under("Parent"), ...over });
  expect(open({ here: [parent, child(blockedOn("user_input", 1))] }).count()).toBe(0);
  expect(open({ here: [parent, child(asks(1))] }).count()).toBe(1);
});

it("is empty with the feature off, and leaves out machines it cannot reach", () => {
  expect(open(several, { off: true }).count()).toBe(0);
  const titles = open(several, { offline: true })
    .rows()
    .map(([, title]) => title);
  expect(titles).toEqual(["Rates", "Invoices", "On its own", "Checkout"]);
});

it("says since when each entry waits, never when its thread last changed", () => {
  const signIn = (needsUserActionAt?: string) =>
    thread("Sign in", {
      updatedAt: minute(50),
      pendingBackgroundTasks: [
        {
          taskId: "login",
          kind: "command",
          awaited: true,
          needsUserAction: true,
          ...(needsUserActionAt === undefined ? {} : { needsUserActionAt }),
        },
      ],
    });
  const since = (...here: ReadonlyArray<Shell>) =>
    open({ here })
      .list()
      .entries.map((entry) => entry.since);
  const iso = (at: number) => DateTime.formatIso(minute(at));
  const late = { updatedAt: minute(50) };
  expect(
    since(
      lead("Lead", { ...asks(1), ...late }),
      thread("Child", { ...under("Lead"), ...blockedOn("command", 2), ...late }),
      signIn(iso(3)),
    ),
  ).toEqual([iso(1), iso(2), iso(3)]);
  // An older server does not say, and the thread's last update would be a wrong answer.
  expect(since(signIn())).toEqual([null]);
});

it("knows the one place a notification about a lead can open", () => {
  const app = open(several);
  expect(app.onlyPlace("Billing")).toEqual({
    thread: { environmentId: here, threadId: "Invoices" },
    requestId: "command-3",
    askedAt: DateTime.toEpochMillis(minute(3)),
  });
  // Several things wait there, so the lead itself has to do.
  expect(app.onlyPlace("Checkout")).toBeNull();
  // Unless the notification says which one it is about, also for a lead this app does not know.
  const asked = { threadId: ThreadId.make("Rates"), requestId: RuntimeRequestId.make("second") };
  for (const about of [{ environmentId: here, threadId: ThreadId.make("Checkout") }, null]) {
    expect(app.place(about, asked)).toMatchObject({
      thread: { environmentId: here, threadId: "Rates" },
      requestId: "second",
    });
  }
  expect(app.place(null, { ...asked, threadId: ThreadId.make("Quiet") })).toBeNull();
  expect([...app.read]).toEqual([]);
});
