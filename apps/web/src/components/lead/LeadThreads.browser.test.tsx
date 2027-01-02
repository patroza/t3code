// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced atoms need a live server connection; this test guards the fork surfaces against upstream merges
import "~/index.css";
import {
  cardDraftsAtom,
  type LeadCard,
  type LeadChild,
  type NeedsYouEntry,
} from "@t3tools/client-runtime/state/lead-threads";
import { setCardAnswerBox } from "@t3tools/client-runtime/state/card-answer-box";
import { type CardAnswer, cardAnswersAtom } from "@t3tools/client-runtime/state/card-answer-state";
import type { Overview, OverviewRow } from "@t3tools/client-runtime/state/lead-row";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { placeRequestAtom } from "@t3tools/client-runtime/state/question-place";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RegistryContext } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createRef } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const state = vi.hoisted(() => ({
  send: vi.fn(),
  navigate: vi.fn(),
  catchUp: vi.fn(),
  dismissCatchUp: vi.fn(),
  childrenAtom: null as unknown,
  countsAtom: null as unknown,
  cardsAtom: null as unknown,
  composerAsksAtom: null as unknown,
  workShownAtom: null as unknown,
  catchUpOfferAtom: null as unknown,
  updatesAtom: null as unknown,
  freshStartAtom: null as unknown,
  startsFreshLaterAtom: null as unknown,
  deliverUpdates: vi.fn(),
  briefAtom: null as unknown,
  needsYouAtom: null as unknown,
  needsYouButtonAtom: null as unknown,
  onlySnoozedCountAtom: null as unknown,
  snoozedAtom: null as unknown,
  snoozedCountAtom: null as unknown,
  canSnoozeAtom: null as unknown,
  canTellAtom: null as unknown,
  snoozeQuestion: vi.fn(),
  snoozeQuestionAndTell: vi.fn(),
  wakeQuestion: vi.fn(),
  lateAnswersAtom: null as unknown,
  start: vi.fn(),
  takeBack: vi.fn(),
  sendNow: vi.fn(),
  lateAtom: null as unknown,
  openBox: vi.fn(),
  leaveBox: vi.fn(),
  boxClosedAtom: null as unknown,
  boxPicksAtom: null as unknown,
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.send }));
vi.mock("../../state/cardAnswersFork", () => ({
  cardAnswers: {
    start: state.start,
    takeBack: state.takeBack,
    sendNow: state.sendNow,
    lateAtom: () => state.lateAtom,
    openBox: state.openBox,
    leaveBox: state.leaveBox,
    leaveListed: () => undefined,
    isBoxClosedAtom: () => state.boxClosedAtom,
    boxPicksAtom: () => state.boxPicksAtom,
    answer: (thread: ScopedThreadRef, request: ThreadPendingUserInput, answers: unknown) =>
      state.send({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, requestId: request.requestId, answers },
      }),
  },
}));
const overviewAtom = await vi.hoisted(async () => {
  const { keepAlive, make } = await import("effect/reactivity/Atom");
  return keepAlive(make<Overview>({ groups: [], connecting: false, loading: false }));
});
vi.mock("../../state/leadThreads", async (original) => ({
  ...(await original<typeof import("../../state/leadThreads")>()),
  useIsLeadThread: () => true,
  useLeadRefreshesQuietly: () => true,
  useLeadProjects: () => [],
  useLeadProjectIndex: () => new Map(),
  overviewAtom,
  leadFamiliesAtom: overviewAtom,
  leadThreads: {
    updatesAtom: () => state.updatesAtom,
    freshStartAtom: () => state.freshStartAtom,
    startsFreshLaterAtom: () => state.startsFreshLaterAtom,
    deliverUpdates: state.deliverUpdates,
    childrenAtom: () => state.childrenAtom,
    countsAtom: () => state.countsAtom,
    cardsAtom: () => state.cardsAtom,
    composerAsksAtom: () => state.composerAsksAtom,
    workShownAtom: () => state.workShownAtom,
    catchUpOfferAtom: () => state.catchUpOfferAtom,
    briefAtom: () => state.briefAtom,
    get needsYouAtom() {
      return state.needsYouAtom;
    },
    lateAnswersAtom: () => state.lateAnswersAtom,
    canSnoozeQuestionAtom: () => state.canSnoozeAtom,
    canTellSnoozedQuestionAtom: () => state.canTellAtom,
    snoozedCountOfAtom: () => state.snoozedCountAtom,
    snoozeQuestion: state.snoozeQuestion,
    snoozeQuestionAndTell: state.snoozeQuestionAndTell,
    wakeQuestion: state.wakeQuestion,
    get onlySnoozedCountAtom() {
      return state.onlySnoozedCountAtom;
    },
    get snoozedAtom() {
      return state.snoozedAtom;
    },
    get snoozedCountAtom() {
      return state.snoozedCountAtom;
    },
    get needsYouButtonAtom() {
      return state.needsYouButtonAtom;
    },
  },
}));
vi.mock("./useLeadThreadActions", () => ({
  useLeadProjectRef: () => ({ environmentId: "env", projectId: "project" }),
  useLeadThreadsEnabled: () => true,
  useLeadThreadActions: () => ({
    createLead: state.send,
    catchUp: state.catchUp,
    dismissCatchUp: state.dismissCatchUp,
  }),
}));

import { SidebarProvider } from "../ui/sidebar";
import { createSearchHighlight } from "../sidebar/SidebarSearchResults";
import { SidebarThreadHeader } from "../sidebar/SidebarThreadHeader";
import { LeadSyncStatus } from "./LeadSyncStatus";
import { LeadThreadDetails } from "./LeadThreadPanel";
import { LeadThreadQuestions } from "./LeadThreadQuestions";
import { NeedsYouButton, NeedsYouDialogHost } from "./NeedsYou";

const environmentId = EnvironmentId.make("env");
const NO_OVERVIEW: Overview = {
  groups: [],
  connecting: false,
  loading: false,
};
state.cardsAtom = Atom.make([]);
state.composerAsksAtom = Atom.make(false);
state.lateAnswersAtom = Atom.make([]);
state.lateAtom = Atom.make({ reason: "Its server is away.", canSend: true });
state.canSnoozeAtom = Atom.make(true);
state.canTellAtom = Atom.make(true);
state.snoozedAtom = Atom.make([]);
state.snoozedCountAtom = Atom.make(0);
state.onlySnoozedCountAtom = Atom.make(0);
state.boxClosedAtom = Atom.make(false);
state.boxPicksAtom = Atom.make("");
state.freshStartAtom = Atom.make(null);
state.startsFreshLaterAtom = Atom.make(false);
const lead = { environmentId, threadId: ThreadId.make("lead") };

const card = (child: LeadChild, over: Partial<LeadCard> = {}): LeadCard => ({
  id: child.question?.requestId ?? child.title,
  thread: child.thread,
  title: child.title,
  machine: null,
  own: false,
  question: child.question,
  waitsFor: null,
  workflows: [],
  ...over,
});

const asking = (id: string, title: string, question: string): LeadChild => ({
  thread: { environmentId, threadId: ThreadId.make(id) },
  title,
  state: "needs-you",
  mark: "needs-you",
  reason: null,
  needs: null,
  receded: false,
  machine: null,
  readOnly: false,
  linked: false,
  question: {
    requestId: RuntimeRequestId.make(`request-${id}`),
    createdAt: "2026-12-24T00:00:00.000Z",
    responseCapability: "live",
    dismissible: false,
    questions: [
      {
        id: "q",
        header: "Choice",
        question,
        multiSelect: false,
        options: [
          { label: "$50", description: "" },
          { label: "$75", description: "" },
        ],
      },
    ],
  },
});

it("lists a lead's threads and sends an answer to the thread that asked", async () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.countsAtom = Atom.make({ "needs-you": 3 });
  state.childrenAtom = Atom.make<ReadonlyArray<LeadChild>>([
    asking("tone", "Rewrite checkout messages", "Which tone?"),
    asking("shipping", "Add free shipping", "Which subtotal?"),
    {
      ...asking("coupon", "Fix the coupon", ""),
      state: "open",
      mark: "done",
      reason: () => "PR #3414 in review",
      question: null,
    },
    {
      ...asking("docs", "Update the docs", ""),
      state: "ready",
      mark: "ready",
      question: null,
    },
  ]);
  state.cardsAtom = Atom.make([
    card(asking("tone", "Rewrite checkout messages", "Which tone?")),
    card(asking("shipping", "Add free shipping", "Which subtotal?")),
  ]);
  state.workShownAtom = Atom.make(false);
  state.catchUpOfferAtom = Atom.make(null);
  state.updatesAtom = Atom.make(null);
  state.briefAtom = Atom.make(
    AsyncResult.success({
      brief: {
        writtenAt: DateTime.makeUnsafe("2026-12-24T18:00:00.000Z"),
        goal: "Launch checkout.",
        decisions: [
          {
            id: "1",
            at: DateTime.makeUnsafe("2026-12-24T17:00:00.000Z"),
            quote: "never touch production",
            about: "where to work",
          },
        ],
        rules: [],
        doneWhen: ["Free shipping is live"],
        openQuestions: [],
        passedOn: [
          { id: "passed-1", quote: "one processor each", by: "Containers thread", about: null },
        ],
        promises: ["Show the table on Monday"],
        ruleStates: [
          { id: "1", quote: "no odd prices", state: "building", detail: "acme/app#7" },
          { id: "2", quote: "one date helper", state: "working", detail: "rule one-date-helper" },
        ],
        checks: [
          { check: "rule newest-first", wishes: 12, yesPassedOnBy: null },
          { check: "mails.test.ts", wishes: 3, yesPassedOnBy: "Release lead, 26 December" },
        ],
        unsorted: [],
        unreadCount: 0,
      },
    }),
  );
  const onOpenThread = vi.fn();
  await using screen = await render(
    <>
      <LeadThreadDetails threadRef={lead}>Branch and workspace</LeadThreadDetails>
      <LeadThreadQuestions threadRef={lead} onOpenThread={onOpenThread} />
    </>,
  );
  await expect
    .element(
      screen.getByRole("heading", {
        name: "3 waiting for you, 2 threads active, 4 threads in total",
      }),
    )
    .toHaveTextContent("3 need you · 2 active · 4 threads");
  await expect.element(screen.getByRole("list", { name: "Ready to merge" })).toBeInTheDocument();
  await expect.element(screen.getByText("PR #3414 in review")).toBeInTheDocument();
  await expect.element(screen.getByText("Branch and workspace")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("lead-catch-up")).not.toBeInTheDocument();

  await expect.element(screen.getByText("Your decisions")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Brief" }).click();
  // Nobody may take what another agent claims for something the user said here.
  const passedOn = screen.getByRole("region", { name: "Passed on by others, not said here" });
  await expect.element(passedOn.getByText("Containers thread")).toBeInTheDocument();
  const becoming = screen.getByRole("region", { name: "Becoming a lint rule or test" });
  await expect.element(becoming.getByText("acme/app#7")).toBeInTheDocument();
  await expect.element(becoming.getByText("rule one-date-helper")).not.toBeInTheDocument();
  const checks = screen.getByRole("region", { name: "Your wishes that a check enforces" });
  await expect.element(checks.getByText("rule newest-first (12)")).toBeInTheDocument();
  await expect.element(checks.getByText("rule one-date-helper")).toBeInTheDocument();
  const onPassedYes = screen.getByRole("region", {
    name: "Enforced by a check, with your yes passed on by others",
  });
  await expect.element(onPassedYes.getByText(/mails\.test\.ts \(3\)/)).toBeInTheDocument();
  await expect.element(onPassedYes.getByText("Release lead, 26 December")).toBeInTheDocument();
  const promised = screen.getByRole("region", { name: "Promised to you" });
  await expect.element(promised.getByText("Show the table on Monday")).toBeInTheDocument();
  await expect
    .element(screen.getByRole("region", { name: "Your decisions" }).getByText(/production/))
    .toBeInTheDocument();
  await expect
    .element(screen.getByRole("region", { name: "Open questions" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Next question" }).click();
  await screen.getByRole("button", { name: /\$75/ }).click();
  await vi.waitFor(() =>
    expect(state.send).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: "shipping", requestId: "request-shipping", answers: { q: "$75" } },
    }),
  );
});

it("keeps the lead's own card beside its threads' questions, until it is answered", async () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.cardsAtom = Atom.make([
    card(asking("lead", "", "Delete it?"), { own: true }),
    card(asking("tone", "Rewrite checkout messages", "Which tone?")),
  ]);
  state.catchUpOfferAtom = Atom.make(null);
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />,
  );
  state.cardsAtom = Atom.make([]);
  await expect.element(screen.getByRole("region", { name: "Question for you" })).toBeVisible();
  await expect.element(screen.getByText("1 of 2")).toBeVisible();
  await screen.getByRole("button", { name: /\$75/ }).click();
  await vi.waitFor(() =>
    expect(state.send).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: "lead", requestId: "request-lead", answers: { q: "$75" } },
    }),
  );
});

it("leads from a wait without a question straight to the workflow that asks", async () => {
  state.navigate.mockReset();
  state.cardsAtom = Atom.make([
    card(
      { ...asking("smart", "Install on Smart", ""), question: null },
      {
        machine: "smart",
        waitsFor: "Check the dry run once a minute",
        workflows: [{ runId: "run-1", title: "DRY RUN of T3 release" }],
      },
    ),
  ]);
  state.catchUpOfferAtom = Atom.make(null);
  const onOpenThread = vi.fn();
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={onOpenThread} />,
  );
  state.cardsAtom = Atom.make([]);
  await expect
    .element(screen.getByRole("region", { name: "Install on Smart needs you" }))
    .toBeVisible();
  await screen.getByRole("button", { name: "DRY RUN of T3 release" }).click();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/workflows",
    search: { env: environmentId, run: "run-1" },
  });
  await screen.getByRole("button", { name: "Show in conversation: Install on Smart" }).click();
  expect(onOpenThread).toHaveBeenCalledWith("smart", environmentId);
});

it("offers to catch up a user who was away, and to dismiss that", async () => {
  state.childrenAtom = Atom.make<ReadonlyArray<LeadChild>>([]);
  state.catchUpOfferAtom = Atom.make({ sinceMs: 1, awayMs: 9 * 3_600_000 });
  state.updatesAtom = Atom.make(null);
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />,
  );
  await expect.element(screen.getByText("You were away for 9h")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Catch me up" }).click();
  expect(state.catchUp).toHaveBeenCalledWith(lead);
  await screen.getByRole("button", { name: "Dismiss catching up" }).click();
  expect(state.dismissCatchUp).toHaveBeenCalledWith(lead);
});

it("offers a new lead thread in the sidebar header", async () => {
  await using screen = await render(
    <SidebarProvider>
      <SidebarThreadHeader
        hasProjects
        newThreadDisabled={false}
        newThreadInProjectShortcutLabel={null}
        newThreadShortcutLabel={null}
        onNewThread={() => {}}
        projectScope={null}
        showNewThreadInProjectHint={false}
        searchInputRef={createRef()}
        isSearching={false}
        searchHighlight={createSearchHighlight()}
        onSearchClick={() => {}}
        searchQuery=""
        searchResultKeys={[]}
        onClearSearch={() => {}}
        onSearchKeyDown={() => {}}
        onSearchQueryChange={() => {}}
      />
    </SidebarProvider>,
  );
  await expect.element(screen.getByTestId("new-lead-thread")).toBeInTheDocument();
});

it("lists what needs the user, answers, and leads to the message box", async () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.navigate.mockReset();
  const entry = (id: string, leadTitle: string | null): NeedsYouEntry => ({
    key: id,
    lead:
      leadTitle === null
        ? null
        : { ref: { environmentId, threadId: ThreadId.make(`lead-${id}`) }, title: leadTitle },
    card: card(asking(id, `Thread ${id}`, `Which one for ${id}?`)),
    approval: null,
    since: id === "third" ? null : "2026-12-25T12:00:00.000Z",
    until: null,
    told: false,
  });
  const count = Atom.make<number | null>(null);
  state.needsYouButtonAtom = count;
  state.needsYouAtom = Atom.make({
    entries: [entry("first", "Checkout"), entry("second", "Billing"), entry("third", null)],
    loading: false,
  });
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <SidebarProvider>
        <NeedsYouDialogHost />
        <NeedsYouButton />
      </SidebarProvider>
    </RegistryContext>,
  );
  expect(state.start).toHaveBeenCalled();
  appAtomRegistry.set(count, 3);
  await screen.getByTestId("needs-you").click();

  await expect
    .poll(() => page.getByText(/^Waiting since .*December 2026$/).elements())
    .toHaveLength(2);

  // A number key could answer any of them, so it answers none.
  await userEvent.keyboard("1");
  const second = screen.getByRole("region", { name: "Question from Thread second" });
  await second.getByRole("button", { name: /\$75/ }).click();
  await vi.waitFor(() =>
    expect(state.send).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: "second", requestId: "request-second", answers: { q: "$75" } },
    }),
  );
  expect(state.send).toHaveBeenCalledTimes(1);

  // The lead's box answers for its thread. An agent's own question is asked in its own thread.
  state.openBox.mockReset();
  await second.getByRole("button", { name: "Answer manually" }).click();
  expect(state.openBox).toHaveBeenCalledExactlyOnceWith(
    { environmentId, threadId: "lead-second" },
    expect.objectContaining({ questionId: "q", fromList: true, thread: expect.anything() }),
  );
  await vi.waitFor(() => expect(screen.router?.latestLocation.pathname).toBe("/env/lead-second"));
  await expect.element(screen.getByTestId("needs-you-list")).not.toBeInTheDocument();
  screen.router?.history.back();
  await expect.element(screen.getByTestId("needs-you-list")).toBeVisible();
  await screen
    .getByRole("region", { name: "Question from Thread third" })
    .getByRole("button", { name: "Answer manually" })
    .click();
  await vi.waitFor(() => expect(screen.router?.latestLocation.pathname).toBe("/env/third"));
  expect(state.openBox).toHaveBeenCalledTimes(1);
  screen.router?.history.back();

  await screen.getByRole("button", { name: "Billing" }).click();
  await vi.waitFor(() => expect(screen.router?.latestLocation.pathname).toBe("/env/lead-second"));
  await expect.element(screen.getByTestId("needs-you-list")).not.toBeInTheDocument();
});

it("always has the overview, which says so when empty and leads to each thread and back", async () => {
  state.needsYouButtonAtom = Atom.make(null);
  state.needsYouAtom = Atom.make({ entries: [], loading: false });
  const row = (id: string, over: Partial<OverviewRow>): OverviewRow => ({
    id,
    thread: { environmentId, threadId: ThreadId.make(id) },
    title: `Thread ${id}`,
    mark: "done",
    reason: null,
    needs: null,
    receded: false,
    machine: null,
    project: null,
    at: null,
    until: null,
    ...over,
  });
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <SidebarProvider>
        <NeedsYouDialogHost />
        <NeedsYouButton />
      </SidebarProvider>
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Overview", exact: true }).click();
  const list = screen.getByTestId("needs-you-list");
  await expect.element(list.getByText("Nothing is going on right now.")).toBeVisible();

  appAtomRegistry.set(overviewAtom, {
    ...NO_OVERVIEW,
    groups: [
      {
        label: "Blocked",
        count: 1,
        rows: [row("stuck", { mark: "failed", reason: () => "PR #12 has conflicts" })],
      },
      {
        label: "Machines that can't be reached",
        count: 2,
        rows: [
          row("far", { thread: null, title: "far", mark: null, reason: () => "Offline" }),
          row("same-name", { thread: null, title: "far", mark: null }),
          row("away", { mark: null, receded: true }),
        ],
      },
      {
        label: "Finished in the last 24 hours",
        count: 12,
        rows: Array.from({ length: 12 }, (_, at) => row(`done-${at}`, {})),
      },
    ],
  });
  const machines = list.getByRole("region", { name: "Machines that can't be reached" });
  await expect.element(machines.getByText("Offline")).toBeVisible();
  await expect.element(machines.getByRole("button", { name: /far/ }).first()).toBeDisabled();
  const machineKeys = [...machines.element().querySelectorAll("[data-entry]")]
    .map((item) => item.getAttribute("data-entry"))
    .slice(0, 2);
  expect(new Set(machineKeys).size).toBe(2);
  await expect.element(list.getByRole("region", { name: "Leads" })).not.toBeInTheDocument();
  await list.getByRole("button", { name: /Thread stuck/ }).click();
  await vi.waitFor(() => expect(screen.router?.latestLocation.pathname).toBe("/env/stuck"));
  await expect.element(list).not.toBeInTheDocument();
  screen.router?.history.back();
  await expect.element(list.getByRole("button", { name: /Thread stuck/ })).toHaveFocus();

  // What was shown in full still is on the way back.
  await list.getByRole("button", { name: "Show all" }).click();
  await list.getByRole("button", { name: "Thread done-11" }).click();
  await vi.waitFor(() => expect(screen.router?.latestLocation.pathname).toBe("/env/done-11"));
  screen.router?.history.back();
  await expect.element(list.getByRole("button", { name: "Thread done-11" })).toHaveFocus();
  appAtomRegistry.set(overviewAtom, NO_OVERVIEW);
});

it("goes from the list to the thread that asks, at its question, and back to the list", async () => {
  const child = asking("tone", "Rewrite checkout messages", "Which tone?");
  const entry = (over: Partial<NeedsYouEntry> = {}): NeedsYouEntry => ({
    key: "tone",
    lead: { ref: lead, title: "Checkout" },
    card: card(child),
    approval: null,
    since: "2026-12-25T12:00:00.000Z",
    until: null,
    told: false,
    ...over,
  });
  const count = Atom.make(3);
  state.needsYouButtonAtom = count;
  state.needsYouAtom = Atom.make({
    entries: [
      entry(),
      entry({ key: "own", card: card(asking("lead", "Checkout", "When?"), { own: true }) }),
      entry({
        key: "wait",
        lead: null,
        card: card({ ...child, title: "Sign in", question: null }),
      }),
      entry({
        key: "approval",
        card: card({ ...child, title: "Publish", question: null }),
        approval: {
          requestId: RuntimeRequestId.make("approve"),
          requestKind: "command",
          createdAt: "2026-12-25T12:00:00.000Z",
          detail: "npm publish",
          responseCapability: "live",
        },
      }),
    ],
    loading: false,
  });
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <SidebarProvider>
        <NeedsYouDialogHost />
        <NeedsYouButton />
      </SidebarProvider>
    </RegistryContext>,
  );
  await screen.getByTestId("needs-you").click();
  const list = screen.getByTestId("needs-you-list");
  const show = list.getByRole("button", { name: /^Show in conversation/ });
  await expect.element(show.first()).toBeVisible();
  expect(show.elements()).toHaveLength(4);
  await expect
    .element(list.getByRole("button", { name: "Show in conversation: Publish" }))
    .toHaveTextContent("Approval from Publish");

  await expect
    .element(list.getByRole("button", { name: "Show in conversation: Checkout" }))
    .toHaveTextContent("Question for you");

  // Selecting a card's text goes nowhere.
  await userEvent.dblClick(screen.getByText("Which tone?"));
  expect(screen.router?.latestLocation.pathname).toBe("/");

  await list
    .getByRole("button", { name: "Show in conversation: Rewrite checkout messages" })
    .click();
  await vi.waitFor(() => expect(screen.router?.latestLocation.pathname).toBe("/env/tone"));
  await expect.element(list).not.toBeInTheDocument();
  expect(appAtomRegistry.get(placeRequestAtom)).toMatchObject({
    thread: child.thread,
    requestId: "request-tone",
    askedAt: Date.parse("2026-12-25T12:00:00.000Z"),
  });

  screen.router?.history.back();
  await expect.element(list).toBeVisible();
  await screen.getByRole("button", { name: "Close" }).click();
  await expect.element(list).not.toBeInTheDocument();
  expect(screen.router?.latestLocation.pathname).toBe("/");
  appAtomRegistry.set(placeRequestAtom, null);
});

it("folds the thread's own card and goes to where it asked", async () => {
  state.childrenAtom = Atom.make<ReadonlyArray<LeadChild>>([]);
  state.cardsAtom = Atom.make([
    card(asking("lead", "Checkout", "When?"), { own: true, title: "" }),
  ]);
  state.composerAsksAtom = Atom.make(false);
  state.catchUpOfferAtom = Atom.make(null);
  const onOpenThread = vi.fn();
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={onOpenThread} />,
  );
  await screen.getByRole("button", { name: "Show in conversation: Question for you" }).click();
  await expect.element(screen.getByText("When?")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Show the question and its options" }))
    .toBeVisible();
  expect(onOpenThread).not.toHaveBeenCalled();
  expect(appAtomRegistry.get(placeRequestAtom)).toMatchObject({ requestId: "request-lead" });
  appAtomRegistry.set(placeRequestAtom, null);
});

it("copies a command on a card without jumping, folding or answering", async () => {
  state.send.mockReset();
  state.childrenAtom = Atom.make<ReadonlyArray<LeadChild>>([]);
  const command = "$b = 1; irm 'https://acme.example/a.ps1'";
  const question = `Did it work?\n\n\`\`\`powershell\n${command}\n\`\`\``;
  state.cardsAtom = Atom.make([card(asking("child", "Disk check", question))]);
  state.composerAsksAtom = Atom.make(false);
  state.catchUpOfferAtom = Atom.make(null);
  const onOpenThread = vi.fn();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={onOpenThread} />,
  );
  await screen.getByRole("button", { name: "Copy code" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith(command));
  await expect.element(screen.getByRole("link")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Hide the question and its options" }))
    .toBeVisible();
  expect(onOpenThread).not.toHaveBeenCalled();
  expect(state.send).not.toHaveBeenCalled();
  write.mockRestore();
});

it("says when updates are stuck, and offers to send or show them", async () => {
  state.childrenAtom = Atom.make<ReadonlyArray<LeadChild>>([]);
  state.catchUpOfferAtom = Atom.make(null);
  state.updatesAtom = Atom.make({ kind: "stuck", count: 5, since: 0, canDeliver: true });
  const workShown = Atom.make(false);
  state.workShownAtom = workShown;
  state.deliverUpdates.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />,
  );
  await expect.element(screen.getByText(/^5 updates waiting since/)).toBeInTheDocument();
  await screen.getByRole("button", { name: "Send now" }).click();
  expect(state.deliverUpdates.mock.calls[0]?.[1]).toEqual(lead);
  await screen.getByRole("button", { name: "Show" }).click();
  expect(state.deliverUpdates.mock.calls[0]?.[0].get(workShown)).toBe(true);
});

it("hints calmly that a lead refreshes behind its saved messages", async () => {
  await using screen = await render(<LeadSyncStatus threadRef={lead} phase="syncing" />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Updating…");
});

it("shows a card's Markdown, and selecting its text or opening a link answers nothing", async () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const child = asking("preview", "Preview", "");
  const description = "Down for **ten** minutes, see [the plan](https://example.com/plan)";
  const question = {
    ...child.question!.questions[0]!,
    question: "Type **yes to both** in `#shop`:\n\n- first\n- second",
    options: [{ label: "Rebuild", description }],
  };
  state.cardsAtom = Atom.make([
    card({ ...child, question: { ...child.question!, questions: [question] } }),
  ]);
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />,
  );
  await expect.element(screen.getByText("yes to both", { exact: true })).toBeVisible();
  expect(screen.getByText("yes to both", { exact: true }).element().tagName).toBe("STRONG");
  expect(screen.getByRole("listitem").elements()).toHaveLength(2);
  expect(screen.getByText("ten", { exact: true }).element().tagName).toBe("STRONG");

  const option = screen.getByRole("button", { name: /Rebuild/ });
  await userEvent.dragAndDrop(
    screen.getByText("Rebuild"),
    screen.getByText("ten", { exact: true }),
  );
  expect(document.getSelection()?.toString()).toContain("Down for");
  expect(option.element().getAttribute("aria-pressed")).toBe("false");

  const link = screen.getByRole("link", { name: /the plan/ });
  link.element().addEventListener("click", (event) => event.preventDefault());
  document.getSelection()?.removeAllRanges();
  await link.click();
  expect(option.element().getAttribute("aria-pressed")).toBe("false");

  await screen.getByText("Rebuild").click();
  await vi.waitFor(() =>
    expect(state.send).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: "preview", requestId: "request-preview", answers: { q: "Rebuild" } },
    }),
  );
  expect(state.send).toHaveBeenCalledTimes(1);
});

it("keeps the answer's button in view below a question too long for the card", async () => {
  const child = asking("long", "Preview", "");
  const question = {
    ...child.question!.questions[0]!,
    question: Array.from({ length: 80 }, (_, index) => `Line ${index}`).join("\n\n"),
  };
  state.cardsAtom = Atom.make([
    card({
      ...child,
      question: { ...child.question!, questions: [question, { ...question, id: "q2" }] },
    }),
  ]);
  const registry = AtomRegistry.make();
  registry.set(cardDraftsAtom("request-long"), { q: { customAnswer: "$60" } });
  await using screen = await render(
    <RegistryContext value={registry}>
      <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />
    </RegistryContext>,
  );
  await expect
    .element(screen.getByRole("button", { name: "Answer manually" }))
    .toBeInViewport({ ratio: 1 });
  const next = screen.getByRole("button", { name: "Next", exact: true });
  await expect.element(next).toBeInViewport({ ratio: 1 });
  expect(next.element().closest('[data-slot="scroll-area-viewport"]')).toBeNull();
  await next.click();
  await screen.getByRole("button", { name: "Back", exact: true }).click();
  await expect.element(screen.getByText("$60")).toBeVisible();
});

it("says on the card why its last answer did not count, with the text still there", async () => {
  const child = asking("logo", "Logos", "Keep both?");
  const registry = AtomRegistry.make();
  registry.set(cardAnswersAtom, {
    answered: new Set<string>(),
    refused: new Map([
      [
        "request-logo",
        {
          refusal: { reason: "This question was withdrawn." },
        } as unknown as CardAnswer,
      ],
    ]),
    late: [],
    undecided: new Map(),
  });
  registry.set(cardDraftsAtom("request-logo"), { q: { customAnswer: "Dark is an option" } });
  state.cardsAtom = Atom.make([card(child)]);
  await using screen = await render(
    <RegistryContext value={registry}>
      <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />
    </RegistryContext>,
  );
  await expect.element(screen.getByRole("alert")).toHaveTextContent("This question was withdrawn.");
  await expect.element(screen.getByText("Dark is an option")).toBeVisible();
});

it("names the card the message box answers, says when it closed, and goes back", async () => {
  const child = asking("logo", "Logos", "Which logo?");
  const registry = AtomRegistry.make();
  const closed = Atom.make(false);
  state.boxClosedAtom = closed;
  state.cardsAtom = Atom.make([card(child)]);
  state.openBox.mockReset().mockImplementation((box: ScopedThreadRef, question) =>
    setCardAnswerBox(registry, box, {
      ...question,
      requestId: question.request.requestId,
    }),
  );
  await using screen = await render(
    <RegistryContext value={registry}>
      <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Answer manually" }).click();
  const line = screen.getByTestId("answering-card");
  await expect.element(line).toHaveTextContent("Answering: Which logo?");
  registry.set(closed, true);
  await expect
    .element(line)
    .toHaveTextContent("This question is closed. Your answer was not sent. ✕ makes it a message.");
  await line.getByRole("button", { name: "Back to a normal message" }).click();
  expect(state.leaveBox).toHaveBeenCalledExactlyOnceWith(lead);
});

it("says in the lead that an answer waits to be sent, and takes it back", async () => {
  const answer = {
    messageId: "press",
    answers: { q: "Dark is an option" },
    questions: [],
  } as unknown as CardAnswer;
  state.cardsAtom = Atom.make([]);
  state.lateAnswersAtom = Atom.make([answer]);
  state.catchUpOfferAtom = Atom.make(null);
  state.updatesAtom = Atom.make(null);
  await using screen = await render(
    <LeadThreadQuestions threadRef={lead} onOpenThread={vi.fn()} />,
  );
  const waiting = screen.getByTestId("late-answers");
  await expect.element(waiting.getByText("Waiting to be sent")).toBeVisible();
  await expect.element(waiting.getByText("Dark is an option")).toBeVisible();
  await expect.element(waiting.getByText("Its server is away.")).toBeVisible();
  await waiting.getByRole("button", { name: "Try again" }).click();
  expect(state.sendNow).toHaveBeenCalledWith(answer);
  await waiting.getByRole("button", { name: "Take back" }).click();
  expect(state.takeBack).toHaveBeenCalledWith(answer);
  state.lateAnswersAtom = Atom.make([]);
});

it("snoozes a question from its card, and finds and wakes it from the lead", async () => {
  state.snoozeQuestion.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.wakeQuestion.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const child = asking("tone", "Checkout copy", "Which tone?");
  const thread = { environmentId, threadId: "tone" };
  const cards = Atom.make([card(child)]);
  const count = Atom.make(0);
  const put = { cards: state.cardsAtom, count: state.snoozedCountAtom, list: state.snoozedAtom };
  onTestFinished(() => {
    state.cardsAtom = put.cards;
    state.snoozedCountAtom = put.count;
    state.snoozedAtom = put.list;
  });
  state.cardsAtom = cards;
  state.snoozedCountAtom = count;
  state.snoozedAtom = Atom.make<ReadonlyArray<NeedsYouEntry>>([
    {
      key: "tone",
      lead: { ref: lead, title: "Checkout" },
      card: card(child),
      approval: null,
      since: "2026-12-25T12:00:00.000Z",
      until: "9999-12-31T23:59:59.000Z",
      told: true,
    },
  ]);
  state.needsYouAtom = Atom.make({ entries: [], loading: false });
  state.catchUpOfferAtom = Atom.make(null);
  state.updatesAtom = Atom.make(null);
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <NeedsYouDialogHost />
      <LeadThreadQuestions threadRef={lead} onOpenThread={() => {}} />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Snooze question" }).click();
  await page.getByRole("menuitem", { name: "Indefinitely" }).click();
  await vi.waitFor(() => expect(state.snoozeQuestion).toHaveBeenCalledTimes(1));
  expect(state.snoozeQuestion.mock.calls[0]!.slice(1, 4)).toEqual([
    thread,
    "request-tone",
    "9999-12-31T23:59:59.000Z",
  ]);

  appAtomRegistry.set(cards, []);
  appAtomRegistry.set(count, 1);
  await screen.getByTestId("snoozed-questions").click();
  const area = page.getByTestId("snoozed-area");
  await expect
    .element(area.getByRole("region", { name: "Question from Checkout copy" }))
    .toBeVisible();
  await expect.element(area.getByTestId("snoozed-thread-told")).toBeVisible();
  await area.getByRole("button", { name: "Wake now" }).click();
  await vi.waitFor(() =>
    expect(state.wakeQuestion.mock.calls[0]?.slice(1, 3)).toEqual([thread, "request-tone"]),
  );
});

it("snoozes a question and tells the thread from the submenu", async () => {
  state.snoozeQuestionAndTell.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const child = asking("deploy", "Release", "Deploy now?");
  const thread = { environmentId, threadId: "deploy" };
  const put = { cards: state.cardsAtom, tell: state.canTellAtom };
  onTestFinished(() => {
    state.cardsAtom = put.cards;
    state.canTellAtom = put.tell;
  });
  state.cardsAtom = Atom.make([card(child)]);
  state.canTellAtom = Atom.make(true);
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <LeadThreadQuestions threadRef={lead} onOpenThread={() => {}} />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Snooze question" }).click();
  // Hovering and then clicking the submenu trigger must keep the submenu open.
  await page.getByTestId("snooze-and-tell-trigger").hover();
  await page.getByTestId("snooze-and-tell-trigger").click();
  await page
    .getByTestId("snooze-and-tell-menu")
    .getByRole("menuitem", { name: "Indefinitely" })
    .click();
  await vi.waitFor(() => expect(state.snoozeQuestionAndTell).toHaveBeenCalledTimes(1));
  expect(state.snoozeQuestionAndTell.mock.calls[0]!.slice(1, 4)).toEqual([
    thread,
    "request-deploy",
    "9999-12-31T23:59:59.000Z",
  ]);
});
