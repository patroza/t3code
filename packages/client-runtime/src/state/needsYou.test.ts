import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import {
  formatSnoozeTellMessage,
  snoozeTag,
  snoozeTellMessageId,
} from "@t3tools/shared/questionSnooze";
import { withSnoozeTellNotice } from "./questionSnooze.ts";
import { resolveUserMessagePresentation } from "../userMessage.ts";
import { userCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { type CardAnswer, cardAnswersAtom } from "./cardAnswerState.ts";
import { openRequestsOf, requestsFromRow, withOpenRequests } from "./openRequests.ts";
import { questionSnoozes, snoozedRequestOf, withSnoozedQuestions } from "./questionSnooze.ts";
import { storedQuestionsSource } from "./storedQuestions.ts";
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
  if (request.open !== undefined) return requestsFromRow(request.open);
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
    Atom.make((get) =>
      withSnoozedQuestions(
        get,
        { threads: threadsOf(get(rows), id) } as unknown as OrchestrationV2ShellSnapshot,
        get(cardAnswersAtom),
      ),
    ),
  );
  const connectionPhaseAtom = Atom.family((id: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase | undefined>(
      options.offline === true && id === smart ? undefined : "connected",
    ).pipe(Atom.keepAlive),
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
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (ref: ScopedThreadRef) =>
        Atom.make((get) => {
          read.add(ref.threadId);
          const detail = options.details?.[ref.threadId];
          if (detail !== undefined) return detail;
          const shell = get(snapshotAtom(ref.environmentId))?.threads.find(
            ({ id }) => id === ref.threadId,
          );
          return shell === undefined ? null : detailOf(shell);
        }),
      updatedAtAtom: () => Atom.make(null),
      structureValueAtom: () => Atom.make(null),
    },
    snapshotAtom,
  );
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
              featureFlags: { leadThreads: options.off !== true, questionSnooze: true },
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
      snoozedLeadAsksAtom: shells.snoozedLeadAsksAtom,
      snoozedRequestsAtom: (ref) =>
        Atom.make((get) => {
          const row = get(snapshotAtom(ref.environmentId))?.threads.find(
            ({ id }) => id === ref.threadId,
          );
          const snoozed = row && snoozedRequestOf(row);
          return snoozed?.open === undefined ? null : requestsFromRow(snoozed.open);
        }),
      workflowsLiveAcross: () => Atom.make([]),
      pendingRequestsAtom: openRequestsOf(details).askedRequestsAtom,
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
    registry,
    phaseAtom: connectionPhaseAtom,
    /** As on screen, where a state is read from before it changes. */
    mount: () => {
      const checkout = { environmentId: here, threadId: ThreadId.make("Checkout") };
      registry.mount(leads.needsYouButtonAtom);
      registry.mount(leads.askingRowsAtom);
      registry.mount(leads.needsYouAtom);
      registry.mount(leads.countsAtom(checkout));
    },
    read,
    list,
    snoozed: () =>
      registry.get(leads.snoozedAtom).map(({ card, until }) => [card.title, until] as const),
    snoozedEntries: () => registry.get(leads.snoozedAtom),
    returning: () => registry.get(leads.placementsAtom).returning.size,
    button: () => registry.get(leads.needsYouButtonAtom),
    leadCount: (id: string) => {
      const ref = { environmentId: here, threadId: ThreadId.make(id) };
      return {
        needsYou: registry.get(leads.countsAtom(ref))["needs-you"],
        snoozed: registry.get(leads.snoozedCountOfAtom(ref)),
      };
    },
    canSnooze: (id: string, requestId: string) =>
      registry.get(
        leads.canSnoozeQuestionAtom(
          { environmentId: here, threadId: ThreadId.make(id) },
          requestId,
        ),
      ),
    refuse: (requestId: string) =>
      registry.set(cardAnswersAtom, {
        ...registry.get(cardAnswersAtom),
        refused: new Map([[requestId, {} as CardAnswer]]),
      }),
    late: (answers: ReadonlyArray<CardAnswer>, id: string) => {
      registry.set(cardAnswersAtom, { ...registry.get(cardAnswersAtom), late: answers });
      return registry.get(
        leads.lateAnswersAtom({ environmentId: here, threadId: ThreadId.make(id) }),
      );
    },
    count: () => registry.get(leads.needsYouCountAtom),
    askingRows: () => [...registry.get(leads.askingRowsAtom)].sort(),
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

it("shows an answer that waits to be sent on every lead above its thread", () => {
  const app = open({
    here: [
      lead("Checkout"),
      lead("Billing"),
      thread("Placed by hand", { tags: [ledByTag("Checkout")] }),
      thread("Its own thread", under("Placed by hand")),
    ],
  });
  const answer = {
    environmentId: here,
    threadId: ThreadId.make("Its own thread"),
  } as CardAnswer;
  expect(app.late([answer], "Checkout")).toEqual([answer]);
  expect(app.late([answer], "Billing")).toEqual([]);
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

/** Asks `ask_user` cards, and lists them on its row as a server does. */
const listed = (ids: ReadonlyArray<string>, snoozed: Record<string, number> = {}) => {
  const open = ids.map((id) => ({
    id: RuntimeRequestId.make(id),
    kind: "user_input" as const,
    createdAt: DateTime.formatIso(minute(1)),
    responseCapability: { type: "message" as const },
    questions: [{ id: "q", header: "Plan", question: `${id}?`, options: [] }],
  }));
  return {
    pendingRuntimeRequest: {
      id: open[0]!.id,
      kind: "user_input",
      createdAt: minute(1),
      blocking: false,
      open,
    },
    tags: Object.entries(snoozed).map(([id, at]) =>
      snoozeTag(id, DateTime.toEpochMillis(minute(at)), "once"),
    ),
  } satisfies Partial<Shell>;
};

it("a snoozed question leaves the lead and the list, stays findable, and comes back by itself", () => {
  vi.useFakeTimers({ now: DateTime.toEpochMillis(minute(10)) });
  onTestFinished(() => void vi.useRealTimers());
  const [first, second] = [userCardId("first"), userCardId("second")];
  const child = (snoozed: Record<string, number>) =>
    thread("Rates", { ...listed([first, second], snoozed), ...under("Checkout") });
  const app = open({ here: [lead("Checkout"), child({ [first]: 30 })] });

  // One of two: the other still asks.
  expect(app.count()).toBe(1);
  expect(app.leadCount("Checkout")).toEqual({ needsYou: 1, snoozed: 1 });
  expect(app.leadCards("Checkout").map(({ id }) => id)).toEqual([second]);
  expect(app.canSnooze("Rates", first)).toBe(true);

  // With only snoozed ones left the lead needs nothing, and the button still leads to them.
  app.update({ here: [lead("Checkout"), child({ [first]: 30, [second]: 20 })] });
  expect(app.count()).toBe(0);
  expect(app.leadCount("Checkout")).toEqual({ needsYou: 0, snoozed: 2 });
  expect(app.leadCards("Checkout")).toEqual([]);
  expect(app.list().entries).toEqual([]);
  expect(app.button()).toBe(0);
  expect(app.snoozed()).toEqual([
    ["Rates", DateTime.formatIso(minute(20))],
    ["Rates", DateTime.formatIso(minute(30))],
  ]);

  // An answer that did not count needs the user before the time is up.
  app.refuse(second);
  expect(app.leadCards("Checkout").map(({ id }) => id)).toEqual([second]);

  vi.advanceTimersByTime(21 * 60_000);
  expect(app.leadCount("Checkout")).toEqual({ needsYou: 2, snoozed: 0 });
  expect(app.snoozed()).toEqual([]);
});

it("counts exactly what the list shows, for threads that ask several things", () => {
  const [a, b, c, secret] = ["a", "b", "c", "secret"].map(userCardId) as [
    string,
    string,
    string,
    string,
  ];
  const tooLong = (named: string): Partial<Shell> => ({
    pendingRuntimeRequest: {
      ...listed([named]).pendingRuntimeRequest,
      open: undefined,
      openIds: [b, c].map((id) => RuntimeRequestId.make(id)),
    },
  });
  const details = {
    Long: { ...NOTHING, userCards: [card(b, 2), card(c, 3)] },
    Secret: { ...NOTHING, userCards: [card(b, 2), card(c, 3)] },
  };
  const app = open(
    {
      here: [
        lead("Checkout", { ...listed([secret]), tags: [LEAD_THREAD_TAG] }),
        thread("Rates", { ...under("Checkout"), ...listed([a, b]) }),
        thread("Long", tooLong(b)),
      ],
      smart: [thread("Far", listed([a, c])), thread("Secret", tooLong(secret))],
    },
    { details },
  );
  expect(app.button()).toBe(10);
  expect([...app.read]).toEqual([]);
  expect(app.list().entries).toHaveLength(10);
  expect(app.leadCount("Checkout").needsYou).toBe(3);
  expect(app.leadCards("Checkout")).toHaveLength(3);
  expect(app.askingRows()).toHaveLength(5);
});

it("keeps the number over a return, while the list waits for the server", () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const [a, b, c] = ["a", "b", "c"].map(userCardId) as [string, string, string];
  const behind = {
    pendingRuntimeRequest: {
      ...listed([b]).pendingRuntimeRequest,
      open: undefined,
      openIds: [b, c].map((id) => RuntimeRequestId.make(id)),
    },
  } as Partial<Shell>;
  const far = {
    delegatedFrom: { environmentId: here, threadId: ThreadId.make("Checkout"), title: "Checkout" },
  };
  // Its thread has not heard of the newest question yet.
  const app = open(
    {
      here: [lead("Checkout"), thread("Rates", { ...under("Checkout"), ...listed([a]) })],
      smart: [thread("Long", { ...far, ...behind })],
    },
    { details: { Long: { ...NOTHING, userCards: [card(b, 2)] } } },
  );
  const returns = Atom.make(0).pipe(Atom.keepAlive);
  const resumes = Atom.make(0).pipe(Atom.keepAlive);
  const shellStatus = Atom.make<"cached" | "live">("cached").pipe(Atom.keepAlive);
  app.registry.set(storedQuestionsSource, {
    phaseAtom: app.phaseAtom,
    shellStatusAtom: () => shellStatus,
    returnsAtom: returns,
    connectionStateAtom: () =>
      Atom.make((get) =>
        AsyncResult.success({
          ...AVAILABLE_CONNECTION_STATE,
          confirmedResumes: get(resumes),
        }),
      ),
    isBegun: () => false,
  });
  app.mount();
  const state = () => ({
    button: app.button(),
    lead: app.leadCount("Checkout").needsYou,
    rows: app.askingRows().length,
    listed: app.list().entries.length,
    loading: app.list().loading,
  });
  const answer = (answered: ReadonlyArray<string>, refused: ReadonlyArray<string> = []) =>
    app.registry.set(cardAnswersAtom, {
      ...app.registry.get(cardAnswersAtom),
      answered: new Set(answered),
      refused: new Map(refused.map((id) => [id, {} as CardAnswer])),
    });

  // A fresh start: nothing was on screen yet, so nothing unconfirmed is counted.
  expect(state()).toEqual({ button: null, lead: 0, rows: 0, listed: 0, loading: true });
  app.registry.set(shellStatus, "live");
  const all = { button: 3, lead: 3, rows: 3 };
  expect(state()).toEqual({ ...all, listed: 2, loading: true });
  answer([c]);
  expect(state()).toEqual({ button: 2, lead: 2, rows: 3, listed: 2, loading: false });
  answer([], [c]);
  expect(state()).toEqual({ ...all, listed: 2, loading: true });

  // Back on screen, with a connection that only looks alive.
  app.registry.set(returns, 1);
  expect(state()).toEqual({ ...all, listed: 0, loading: true });
  // An answer given meanwhile counts at once.
  answer([a]);
  expect(state()).toEqual({ button: 2, lead: 2, rows: 2, listed: 0, loading: true });
  app.registry.set(resumes, 1);
  expect(state()).toEqual({ button: 2, lead: 2, rows: 2, listed: 1, loading: true });

  // Back after the connection was lost for long, as on a phone.
  answer([]);
  app.registry.set(app.phaseAtom(smart), "reconnecting");
  vi.advanceTimersByTime(60_000);
  expect(state()).toEqual({ button: 1, lead: 1, rows: 2, listed: 1, loading: false });
  app.registry.set(returns, 2);
  expect(state()).toEqual({ ...all, listed: 0, loading: true });
  app.registry.set(app.phaseAtom(smart), "connected");
  app.registry.set(resumes, 2);
  expect(state()).toEqual({ ...all, listed: 2, loading: true });

  // A phone that still says offline for a moment when it wakes.
  const phases = (phase: "offline" | "connecting" | "connected") => {
    for (const machine of [here, smart]) app.registry.set(app.phaseAtom(machine), phase);
  };
  phases("offline");
  app.registry.set(shellStatus, "cached");
  expect(state().button).toBeNull();
  app.registry.set(returns, 3);
  for (const [next, ms] of [
    ["connecting", 100],
    ["connected", 300],
    ["connected", 1_500],
  ] as const) {
    expect(state()).toEqual({ ...all, listed: 0, loading: true });
    vi.advanceTimersByTime(ms);
    expect(state()).toEqual({ ...all, listed: 0, loading: true });
    phases(next);
  }
  app.registry.set(shellStatus, "live");
  expect(state()).toEqual({ ...all, listed: 2, loading: true });
  // One that stays offline is believed after a second.
  phases("offline");
  app.registry.set(returns, 4);
  expect(state().button).toBe(3);
  vi.advanceTimersByTime(1_000);
  expect(state().button).toBeNull();
});

it("offers short snoozes first, once each, counted from the press", () => {
  vi.useFakeTimers({ now: DateTime.toEpochMillis(minute(10)) });
  onTestFinished(() => void vi.useRealTimers());
  const choices = questionSnoozes(
    DateTime.toDate(minute(10)),
    {
      presets: [
        { kind: "after", minutes: 60 },
        { kind: "after", minutes: 15 },
        { kind: "after", minutes: 2 },
      ],
    },
    mSource,
  );
  expect(choices.map(({ id }) => id)).toEqual([
    "after:5",
    "after:15",
    "after:30",
    "after:2",
    "after:60",
    "indefinite",
  ]);
  vi.advanceTimersByTime(3 * 60_000);
  expect(choices[0]!.pick()).toBe(DateTime.formatIso(minute(18)));
});

it("a settled lead returns when a question snoozed before that is due", () => {
  vi.useFakeTimers({ now: DateTime.toEpochMillis(minute(10)) });
  onTestFinished(() => void vi.useRealTimers());
  const id = userCardId("later");
  const app = open({
    here: [
      lead("Checkout", { settledOverride: "settled", settledAt: minute(5) }),
      thread("Rates", { ...listed([id], { [id]: 30 }), ...under("Checkout") }),
    ],
  });
  expect(app.returning()).toBe(0);
  vi.advanceTimersByTime(21 * 60_000);
  expect(app.returning()).toBe(1);
});

it("marks snoozed questions that the thread was told about", () => {
  vi.useFakeTimers({ now: DateTime.toEpochMillis(minute(10)) });
  onTestFinished(() => void vi.useRealTimers());
  const [quiet, told] = [userCardId("quiet"), userCardId("told")];
  const base = listed([quiet, told]);
  const child = thread("Rates", {
    ...base,
    tags: [
      snoozeTag(quiet, DateTime.toEpochMillis(minute(20)), "q1", false),
      snoozeTag(told, DateTime.toEpochMillis(minute(30)), "t1", true),
    ],
    ...under("Checkout"),
  });
  const app = open({ here: [lead("Checkout"), child] });
  expect(
    app.snoozedEntries().map(({ card, told: wasTold }) => [card.question?.requestId, wasTold]),
  ).toEqual([
    [quiet, false],
    [told, true],
  ]);
});

it("formats snooze-tell messages as T3 Code notices instead of raw agent text", () => {
  const id = snoozeTellMessageId("ask-user:1");
  const raw = formatSnoozeTellMessage({
    untilMs: Date.parse("9999-12-31T23:59:59.000Z"),
    questionPreview: "Deploy now?",
  });
  const base = resolveUserMessagePresentation({
    id,
    role: "user",
    text: raw,
    createdBy: "user",
    creationSource: "server",
  });
  expect(base.attribution).toBe("t3code");
  const shown = withSnoozeTellNotice(id, base, ((value: unknown) => String(value)) as never);
  expect(shown.text).toBe("You postponed this question. The thread goes on without it.");
});
