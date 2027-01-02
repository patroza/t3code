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
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { type CardAnswer, cardAnswersAtom } from "./cardAnswerState.ts";
import { cardDraftsAtom } from "./needsYou.ts";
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

type LoadedThread = Atom.Type<
  ReturnType<Parameters<typeof createLeadThreadAtoms>[1]["threadStateAtom"]>
>;
const loadedThread = (over: object): LoadedThread =>
  AsyncResult.success({ data: Option.none(), error: Option.none(), ...over } as never);

const open = (
  initial: Threads,
  options: {
    readonly offline?: boolean;
    /** What the loaded threads still list as open. */
    readonly pending?: ReadonlyArray<string>;
    readonly off?: boolean;
    readonly details?: Record<string, PendingThreadRequests | null>;
    readonly answered?: ReadonlyArray<string>;
    readonly loads?: Record<string, Atom.Atom<LoadedThread>>;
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
      stateAtom: () => Atom.make({ status: "live" as const }),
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
      ownRequestsAtom: openRequestsOf(details).ownRequestsAtom,
      pendingRequestsAtom: openRequestsOf(details).askedRequestsAtom,
      threadStateAtom: (_environmentId, threadId) =>
        options.loads?.[threadId] ??
        Atom.make(
          options.details?.[threadId] === null
            ? AsyncResult.initial()
            : loadedThread({ status: "live", data: Option.some({ updatedAt: minute(59) }) }),
        ),
      visibleTurnItemsAtom: () => Atom.make([]),
      structureValueAtom: (_ref, select) =>
        Atom.make(
          select({
            runs: [],
            messages: [],
            runtimeRequests: [
              ...(options.answered ?? []).map((id) => ({ id, status: "resolved" })),
              ...(options.pending ?? []).map((id) => ({ id, status: "pending" })),
            ],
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
      const stops = [
        registry.mount(leads.needsYouButtonAtom),
        registry.mount(leads.askingRowsAtom),
        registry.mount(leads.needsYouAtom),
        registry.mount(leads.countsAtom(checkout)),
      ];
      return () => stops.forEach((stop) => stop());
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
    retry: (id: string) =>
      leads.retryUnshown(registry, { environmentId: here, threadId: ThreadId.make(id) }),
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
  const pending = [userCardId("1")];
  expect(open(rows, { details: { Child: NOTHING }, pending }).rows()).toHaveLength(1);
  // A thread loads without what is over, so its row is only behind when it does not list it.
  const over = open(rows, { details: { Child: NOTHING } });
  expect(over.list()).toEqual({ entries: [], loading: true });
  expect(over.leadCards("Lead")).toEqual([]);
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
    {
      details: { Long: { ...NOTHING, userCards: [card(b, 2)] } },
      loads: {
        Long: Atom.make(
          loadedThread({ status: "synchronizing", data: Option.some({ updatedAt: minute(0) }) }),
        ),
      },
    },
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
    isInView: () => inView,
  });
  let inView = true;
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

  // Back after the connection was lost for long while the phone was locked.
  answer([]);
  inView = false;
  app.registry.set(app.phaseAtom(smart), "reconnecting");
  vi.advanceTimersByTime(60_000);
  expect(state()).toEqual({ button: 1, lead: 1, rows: 2, listed: 1, loading: false });
  inView = true;
  app.registry.set(returns, 2);
  expect(state()).toEqual({ ...all, listed: 0, loading: true });
  app.registry.set(app.phaseAtom(smart), "connected");
  app.registry.set(resumes, 2);
  expect(state()).toEqual({ ...all, listed: 2, loading: true });

  // A phone that still says offline for a moment when it wakes.
  const phases = (phase: EnvironmentConnectionPhase) => {
    for (const machine of [here, smart]) app.registry.set(app.phaseAtom(machine), phase);
  };
  inView = false;
  phases("offline");
  app.registry.set(shellStatus, "cached");
  expect(state().button).toBeNull();
  inView = true;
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
  inView = false;
  phases("offline");
  inView = true;
  app.registry.set(returns, 4);
  expect(state().button).toBe(3);
  vi.advanceTimersByTime(1_000);
  expect(state().button).toBeNull();

  // A connection that turns out to have failed: both go together, after that second.
  phases("connected");
  expect(state().button).toBe(3);
  app.registry.set(returns, 5);
  phases("error");
  expect(state()).toEqual({ ...all, listed: 0, loading: true });
  vi.advanceTimersByTime(1_000);
  expect(state()).toMatchObject({ button: null, rows: 0, listed: 0, loading: false });
  // It had failed before this return, so nothing comes up just to go again.
  app.registry.set(returns, 6);
  expect(state().button).toBeNull();

  // Nothing was open at a return, so the next question has nothing to wait for.
  phases("connected");
  app.update({ here: [lead("Checkout")] });
  app.registry.set(returns, 7);
  app.registry.set(resumes, 7);
  vi.advanceTimersByTime(60_000);
  app.registry.set(returns, 8);
  vi.advanceTimersByTime(1_000);
  app.registry.set(resumes, 8);
  vi.advanceTimersByTime(60_000);
  app.update({ here: [lead("Checkout"), thread("Rates", { ...under("Checkout"), ...asks(9) })] });
  expect(state()).toMatchObject({ button: 1, listed: 1, loading: false });
});

it("brings no question back after an outage before the server has said what is open", () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const [own, answered, far] = ["own", "answered", "far"].map(userCardId) as [
    string,
    string,
    string,
  ];
  const rows = (isOver: boolean): Threads => ({
    here: [
      lead("Checkout", { ...listed([own]), tags: [LEAD_THREAD_TAG] }),
      thread("Rates", { ...under("Checkout"), ...(isOver ? {} : listed([answered])) }),
    ],
    smart: [
      thread("Install", {
        ...listed([far]),
        delegatedFrom: {
          environmentId: here,
          threadId: ThreadId.make("Checkout"),
          title: "Checkout",
        },
      }),
    ],
  });
  const app = open(rows(false));
  const returns = Atom.make(0).pipe(Atom.keepAlive);
  const resumes = Atom.make(0).pipe(Atom.keepAlive);
  const shellStatus = Atom.make<"cached" | "live">("live").pipe(Atom.keepAlive);
  app.registry.set(storedQuestionsSource, {
    phaseAtom: app.phaseAtom,
    shellStatusAtom: () => shellStatus,
    returnsAtom: returns,
    connectionStateAtom: () =>
      Atom.make((get) =>
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, confirmedResumes: get(resumes) }),
      ),
    isBegun: () => false,
  });
  let stop = app.mount();
  // What is known of a machine outlives a test, so this one starts confirmed.
  app.registry.set(resumes, 1);
  const cards = () => app.leadCards("Checkout").map(({ question }) => question?.requestId);
  const state = () => ({
    button: app.button(),
    lead: app.leadCount("Checkout").needsYou,
    rows: app.askingRows().length,
    listed: app.list().entries.map(({ card: { question } }) => question?.requestId),
    loading: app.list().loading,
    cards: cards(),
  });
  const connection = (phase: EnvironmentConnectionPhase, status: "cached" | "live") => {
    app.registry.set(shellStatus, status);
    for (const machine of [here, smart]) app.registry.set(app.phaseAtom(machine), phase);
  };
  const all = [own, answered, far];
  const everything = {
    button: 3,
    lead: 3,
    rows: 3,
    listed: all,
    loading: false,
    cards: all,
  };
  // The lead's own card belongs to the open thread, which an outage leaves as it is.
  const nothing = { button: null, lead: 0, rows: 0, listed: [], cards: [own] };
  expect(state()).toEqual(everything);

  // A short break changes nothing, also while the list is still on the way.
  connection("reconnecting", "cached");
  vi.advanceTimersByTime(9_000);
  expect(state()).toEqual(everything);
  connection("connected", "cached");
  expect(state()).toEqual(everything);
  vi.advanceTimersByTime(60_000);
  connection("connected", "live");
  expect(state()).toEqual(everything);

  const typed = { q: { customAnswer: "half an ans" } };
  app.registry.set(cardDraftsAtom(far), typed);
  for (const [phase, ms] of [
    ["reconnecting", 11_000],
    ["error", 0],
    ["offline", 0],
  ] as const) {
    app.update(rows(false));
    connection("connected", "live");
    expect(state()).toEqual(everything);
    connection(phase, "cached");
    vi.advanceTimersByTime(ms);
    expect(state()).toEqual({ ...nothing, loading: false });
    // However long the list takes, and if the connection comes and goes meanwhile.
    for (const next of ["connected", "reconnecting", "connected"] as const) {
      connection(next, "cached");
      for (const wait of [0, 6_000, 31_000, 300_000]) {
        vi.advanceTimersByTime(wait);
        expect(state()).toEqual({ ...nothing, loading: next === "connected" });
      }
    }
    app.update(rows(true));
    connection("connected", "live");
    expect(state()).toEqual({
      button: 2,
      lead: 2,
      rows: 2,
      listed: [own, far],
      loading: false,
      cards: [own, far],
    });
    expect(app.registry.get(cardDraftsAtom(far))).toEqual(typed);
  }

  const waits = (times: ReadonlyArray<number>, expected: object) => {
    for (const ms of times) {
      vi.advanceTimersByTime(ms);
      expect(state()).toMatchObject(expected);
    }
  };
  const gone = { button: null, lead: 0, rows: 0, listed: [] };
  const held = { button: 3, lead: 3, rows: 3, listed: [], loading: true };
  app.update(rows(false));
  connection("connected", "live");

  // Back in the app, with a connection that has not answered yet: the number the user left stays
  // while the server is asked, and the list does not fall back to the old copy.
  app.registry.set(returns, 1);
  waits([0, 4_900], held);
  waits([200, 10_000], { ...gone, loading: true });
  app.registry.set(resumes, 2);
  expect(state()).toEqual(everything);
  // The same with a list that does not arrive.
  app.registry.set(returns, 2);
  connection("connected", "cached");
  waits([0, 29_000], held);
  waits([1_100, 300_000], { ...gone, loading: true });
  connection("connected", "live");
  app.registry.set(resumes, 3);
  expect(state()).toEqual(everything);

  // Back while a machine is away, which the user had seen: its number does not return.
  connection("offline", "cached");
  expect(state()).toMatchObject(gone);
  app.registry.set(returns, 3);
  waits([0, 1_000], gone);
  for (const next of ["connecting", "connected"] as const) {
    connection(next, "cached");
    waits([0, 31_000], gone);
  }
  connection("connected", "live");
  expect(state()).toEqual(everything);

  // A check that was not made leaves the connection up, which a failed one would not have.
  app.registry.set(returns, 4);
  waits([29_900], { ...gone, loading: true });
  waits([200], everything);
  // Answered before a list is on screen again, so there is no other answer to wait for.
  stop();
  app.registry.set(returns, 5);
  app.registry.set(resumes, 4);
  stop = app.mount();
  expect(state()).toEqual(everything);

  // Nothing on screen reads it meanwhile. A short break changes nothing then either.
  for (const [ms, expected] of [
    [5_000, everything],
    [11_000, { ...nothing, loading: true }],
  ] as const) {
    stop();
    connection("reconnecting", "cached");
    vi.advanceTimersByTime(ms);
    connection("connected", "cached");
    stop = app.mount();
    expect(state()).toEqual(expected);
    connection("connected", "live");
    expect(state()).toEqual(everything);
  }
});

it("shows no stored question at the start until the server has said what is open", () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const app = open({ here: [lead("Checkout", listed([userCardId("old")]))] });
  const shellStatus = Atom.make<"cached" | "live">("cached").pipe(Atom.keepAlive);
  app.registry.set(storedQuestionsSource, {
    phaseAtom: app.phaseAtom,
    shellStatusAtom: () => shellStatus,
    returnsAtom: Atom.make(100),
    connectionStateAtom: () => Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
    isBegun: () => false,
  });
  app.registry.set(app.phaseAtom(here), "connecting");
  app.mount();
  app.registry.set(app.phaseAtom(here), "connected");
  for (const ms of [0, 6_000, 31_000, 300_000]) {
    vi.advanceTimersByTime(ms);
    expect(app.list()).toEqual({ entries: [], loading: true });
    expect(app.button()).toBeNull();
  }
  app.registry.set(shellStatus, "live");
  expect(app.button()).toBe(1);
  expect(app.list().entries).toHaveLength(1);
});

it("says which questions it cannot show, and never hides one", () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const ids = ["a", "b", "c"].map(userCardId);
  const long = (...known: ReadonlyArray<string>): Partial<Shell> => ({
    updatedAt: minute(5),
    pendingRuntimeRequest: {
      ...asks(1).pendingRuntimeRequest!,
      id: RuntimeRequestId.make(known[0]!),
      openIds: known.map((id) => RuntimeRequestId.make(id)),
    },
  });
  const at = (updatedAt: DateTime.Utc) =>
    loadedThread({ status: "live", data: Option.some({ updatedAt }) });
  const load = Atom.make(loadedThread({ status: "synchronizing" })).pipe(Atom.keepAlive);
  const partly = Atom.make(at(minute(4))).pipe(Atom.keepAlive);
  const app = open(
    {
      here: [
        lead("Checkout"),
        thread("Gone", { ...under("Checkout"), ...long(...ids) }),
        thread("Partly", { ...under("Checkout"), ...long(...ids) }),
      ],
    },
    {
      details: { Gone: null, Partly: { ...NOTHING, userCards: [card(ids[0]!, 1)] } },
      loads: { Gone: load, Partly: partly },
      pending: ids,
    },
  );
  app.mount();
  const unshown = () =>
    app
      .list()
      .entries.flatMap(({ card: { title, unshown: why } }) =>
        why === undefined ? [] : [[title, why.reason, why.count]],
      );
  const shown = () =>
    app.list().entries.reduce((sum, { card: { unshown: why } }) => sum + (why?.count ?? 1), 0);

  expect(app.list()).toMatchObject({ entries: [{ card: { title: "Partly" } }], loading: true });
  // The thread has caught up and still has no card for the two others.
  app.registry.set(partly, at(minute(5)));
  expect(unshown()).toEqual([["Partly", "no-card", 2]]);
  // One that cannot be loaded says so at once, one that hangs after a while.
  app.registry.set(load, loadedThread({ status: "empty", error: Option.some({}) }));
  expect(unshown()).toContainEqual(["Gone", "unloaded", 3]);
  expect(app.list().loading).toBe(false);
  expect(shown()).toBe(app.count());
  // The cards at the lead are the same ones.
  const atLead = app.leadCards("Checkout").map(({ title, unshown: why }) => [title, why?.count]);
  expect(atLead).toHaveLength(3);
  expect(atLead).toEqual(
    expect.arrayContaining([
      ["Gone", 3],
      ["Partly", undefined],
      ["Partly", 2],
    ]),
  );
  app.registry.set(load, loadedThread({ status: "synchronizing" }));
  expect(app.list().loading).toBe(true);
  vi.advanceTimersByTime(10_000);
  expect(unshown()).toContainEqual(["Gone", "unloaded", 3]);
  app.retry("Gone");
  expect(app.list().loading).toBe(true);
  // All answered on this device, while the row still has them.
  app.registry.set(load, loadedThread({ status: "empty", error: Option.some({}) }));
  app.registry.set(cardAnswersAtom, {
    ...app.registry.get(cardAnswersAtom),
    answered: new Set(ids),
  });
  expect(app.list()).toEqual({ entries: [], loading: false });
  expect(app.leadCards("Checkout").filter(({ unshown: why }) => why !== undefined)).toEqual([]);
});

it("never says that a question which is over in its thread could not be loaded", () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const child = (over: Partial<Shell> = {}) => ({
    here: [lead("Checkout"), thread("Child", { ...under("Checkout"), ...over })],
  });
  const asked = asks(1).pendingRuntimeRequest!;
  // A row that is too long for its questions, and one of an older server.
  for (const request of [{ ...asked, openIds: [asked.id] }, asked]) {
    const app = open(child({ pendingRuntimeRequest: request }), { details: { Child: NOTHING } });
    app.mount();
    expect(app.list()).toEqual({ entries: [], loading: true });
    vi.advanceTimersByTime(60_000);
    expect(app.list()).toEqual({ entries: [], loading: true });
    expect(app.leadCards("Checkout")).toEqual([]);
    app.update(child());
    expect(app.list()).toEqual({ entries: [], loading: false });
  }
  // A secret or link card is never among the requests of its thread, so its row decides.
  const secret = { ...asked, id: RuntimeRequestId.make("secret-card"), userOnly: true };
  const app = open(child({ pendingRuntimeRequest: secret }), { details: { Child: NOTHING } });
  expect(app.list()).toMatchObject({ entries: [{ card: { title: "Child" } }], loading: false });
  expect(app.leadCards("Checkout").map(({ unshown }) => unshown)).toEqual([undefined]);
});

it("shows a secret or link card beside questions at the lead too", () => {
  const [question, secret] = [userCardId("question"), "secret-card"];
  const app = open(
    {
      here: [
        lead("Checkout"),
        thread("Child", {
          ...under("Checkout"),
          pendingRuntimeRequest: {
            ...asks(1).pendingRuntimeRequest!,
            id: RuntimeRequestId.make(secret),
            openIds: [RuntimeRequestId.make(question)],
          },
        }),
      ],
    },
    { details: { Child: { ...NOTHING, userCards: [card(question, 1)] } }, pending: [question] },
  );
  expect(app.leadCards("Checkout").map((one) => one.question?.requestId ?? null)).toEqual([
    question,
    null,
  ]);
  expect(app.list().entries).toHaveLength(2);
  expect(app.leadCount("Checkout").needsYou).toBe(2);
});

it("leaves a lead's own questions out of its number while its machine cannot be reached", () => {
  const app = open({
    here: [lead("Checkout", asks(1)), thread("Child", { ...under("Checkout"), ...asks(2) })],
  });
  expect(app.leadCount("Checkout").needsYou).toBe(2);
  app.registry.set(app.phaseAtom(here), "error");
  expect(app.button()).toBeNull();
  expect(app.leadCount("Checkout").needsYou).toBe(0);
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
