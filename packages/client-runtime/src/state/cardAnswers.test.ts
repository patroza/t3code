import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import { snoozeTag } from "@t3tools/shared/questionSnooze";
import { movedRequestId } from "@t3tools/shared/movedThread";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { cardAnswerBoxAtom, cardAnswerRunId, leftInBoxAtom, writtenLine } from "./cardAnswerBox.ts";
import {
  type CardAnswer,
  cardAnswersAtom,
  decodeCardAnswer,
  encodeCardAnswer,
  forgetCardAnswers,
  openCardRequests,
  withCardAnswers,
} from "./cardAnswerState.ts";
import {
  approvalReasonAtom,
  cardAnswerFiles,
  cardAnswerKeys,
  cardRefusalAtom,
  createCardAnswers,
} from "./cardAnswers.ts";
import { cardDraftsAtom } from "./needsYou.ts";
import { withInstantAnswers } from "./instantAnswers.ts";
import {
  type KnownRequests,
  openRequestsOf,
  requestsFromRow,
  withOpenRequests,
} from "./openRequests.ts";
import { withSnoozedQuestions } from "./questionSnooze.ts";
import { v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import { runAtomCommand } from "./runtime.ts";
import {
  makeThreadRequestsResolvedAnnouncer,
  onThreadRequestsResolved,
  type PendingThreadRequests,
} from "./threadRequests.ts";

const environmentId = EnvironmentId.make("env");
const thread = { environmentId, threadId: v2ThreadId };
const createdAt = "2026-12-27T19:51:25.000Z";
const open = (id: string) => ({
  id: RuntimeRequestId.make(`ask-user:${id}`),
  kind: "user_input" as const,
  createdAt,
  responseCapability: { type: "message" as const },
  responseMode: "message" as const,
  questions: [
    {
      id: "answer",
      header: "Question",
      question: "Keep both?",
      options: [{ label: "Keep both", description: "As today" }],
    },
  ],
});
const drafts = { answer: { customAnswer: "Dark is an option" } };
const OVER = "Not sent: this question was already answered or taken back.";
const answers = { answer: "Dark is an option" };

type Deps = Parameters<typeof createCardAnswers>[0];
type Ended = Atom.Type<ReturnType<Deps["structureValueAtom"]>>;
type Sent = { readonly input: { readonly commandId: string } };
type Run = (sent: Sent) => Effect.Effect<{ readonly sequence: number }, Error>;
/** The thread as the server has it once a question is over, or still open without an answer. */
const counted = (said?: Record<string, string | ReadonlyArray<string>>, id = "ask-user:one") =>
  [
    {
      id,
      status: said === undefined ? "pending" : "resolved",
      answers: said,
    },
  ] as unknown as Ended;
const accepted: Run = () => Effect.succeed({ sequence: 7 });
const refusingWith =
  (message: string): Run =>
  () =>
    Effect.fail(Object.assign(new Error(message), { _tag: "OrchestrationDispatchCommandError" }));
const refusing = refusingWith("Not now.");
const over = refusingWith("Runtime request ask-user:one is resolved.");
const session = (...scopes: Array<AuthEnvironmentScope>) =>
  AsyncResult.success({ authenticated: true, scopes } as unknown as AuthSessionState);

let presses = 0;
function setup(
  run: Run,
  over: {
    saved?: Array<string>;
    connected?: boolean;
    storage?: Deps["storage"];
    messages?: Deps["messages"];
    /** What the thread asks, in place of `own`. */
    asked?: Atom.Atom<KnownRequests | null>;
    /** Resolves when the box's drafts of the last run are read. */
    loaded?: Promise<unknown>;
    returns?: Atom.Atom<number>;
  } = {},
) {
  const registry = AtomRegistry.make();
  const saved = over.saved ?? [];
  const phase = Atom.make<"connected" | "reconnecting">(
    over.connected === false ? "reconnecting" : "connected",
  ).pipe(Atom.keepAlive);
  const listed = Atom.make(["one", "two"]).pipe(Atom.keepAlive);
  const listing = Atom.make<Atom.Type<ReturnType<Deps["threadShellAtom"]>>>({
    archivedAt: null,
  }).pipe(Atom.keepAlive);
  const notify = vi.fn<Deps["notify"]>();
  const mayAnswer = Atom.make<ReturnType<typeof session>>(
    session(AuthOrchestrationOperateScope),
  ).pipe(Atom.keepAlive);
  const sent = vi.fn(run);
  const own = Atom.make<PendingThreadRequests | null>(null).pipe(Atom.keepAlive);
  const commands = withInstantAnswers({
    respondToUserInput: { label: "answer", run: (_registry, input) => sent(input as Sent) },
    dismissUserInput: { label: "dismiss", run: (_registry, input) => sent(input as Sent) },
    respondToApproval: { label: "approve", run: (_registry, input) => sent(input as Sent) },
  } satisfies Parameters<typeof withInstantAnswers>[0]);
  const ended = Atom.make<Ended>(null).pipe(Atom.keepAlive);
  /** The same on the machine a thread moved to. */
  const endedThere = Atom.make<Ended>(null).pipe(Atom.keepAlive);
  const written = new Map<RunId, { text: string; files: ReadonlyArray<string> }>();
  const upload = vi.fn<Deps["box"]["upload"]>();
  const backToList = vi.fn<Deps["box"]["backToList"]>();
  const moveToMessage = vi.fn<Deps["box"]["moveToMessage"]>((runId) => void written.delete(runId));
  const recording = new Set<RunId>();
  const failed = new Set<RunId>();
  const ownShown = Atom.make((get) => {
    const requests = get(own);
    return requests && openCardRequests(requests, get(cardAnswersAtom));
  });
  // As in the apps, a row changes with the answers. The same one again after many ends a loop.
  const rowBuilt = vi.fn();
  const listedRow = Atom.make((get) => {
    get(cardAnswersAtom);
    rowBuilt();
    const row = get(listing);
    return row !== null && rowBuilt.mock.calls.length < 200 ? { ...row } : row;
  });
  const connectNow = vi.fn(() => Effect.void);
  const inField = new Map<string, Record<string, PendingUserInputDraftAnswer>>();
  const cards = createCardAnswers({
    registry,
    storage: over.storage ?? {
      load: async () => saved.flatMap((json) => decodeCardAnswer(json) ?? []),
      save: async (waiting) => {
        saved.splice(0, saved.length, ...waiting.map((answer) => encodeCardAnswer(answer)));
      },
    },
    shellStatusAtom: () => Atom.make("live" as const),
    connectionPhaseAtom: () => phase,
    sessionStateAtom: () => mayAnswer,
    connectNow: { label: "connect", run: connectNow },
    connectionStateAtom: () => Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
    returnsAtom: over.returns ?? Atom.make(0),
    threadDrafts: (_thread, requestId) => inField.get(requestId) ?? {},
    commands,
    pendingRequestsAtom: () => over.asked ?? ownShown,
    structureValueAtom: (ref) => (ref.environmentId === environmentId ? ended : endedThere),
    messages: over.messages ?? (async () => mSource),
    box: {
      read: (runId) => written.get(runId) ?? { text: "", files: [] },
      isPreparing: () => false,
      setText: (runId, text) => void written.set(runId, { files: [], ...written.get(runId), text }),
      clear: (runId) => void written.delete(runId),
      moveToMessage,
      isRecording: (runId) => recording.has(runId),
      canRetryRecording: (runId) => failed.has(runId),
      ...(over.loaded === undefined ? {} : { loaded: () => over.loaded! }),
      runIds: () => [...written.keys()],
      upload,
      backToList,
    },
    threadShellAtom: (ref) => (ref.environmentId === environmentId ? listedRow : Atom.make(null)),
    notify,
    randomId: () => `press-${(presses += 1)}`,
  });
  // What the thread's row and its details still list; both lag behind the server.
  const row = () => {
    const requests = registry.get(listed).map(open);
    const snapshot = {
      threads: [
        {
          ...v2ThreadShell,
          pendingRuntimeRequest:
            requests[0] === undefined
              ? null
              : {
                  id: requests[0].id,
                  kind: "user_input",
                  createdAt: DateTime.makeUnsafe(createdAt),
                  blocking: false,
                  open: requests,
                },
        },
      ],
    } as unknown as OrchestrationV2ShellSnapshot;
    return withCardAnswers(snapshot, registry.get(cardAnswersAtom)).threads[0]!;
  };
  const shown = () =>
    (
      openCardRequests(
        requestsFromRow(registry.get(listed).map(open)),
        registry.get(cardAnswersAtom),
      ).userCards ?? []
    ).map(({ requestId }) => requestId.replace("ask-user:", ""));
  const card = (id: string) => requestsFromRow([open(id)]).userCards![0]!;
  return {
    registry,
    saved,
    phase,
    listed,
    listing,
    rowBuilt,
    own,
    ownShown,
    ended,
    endedThere,
    written,
    recording,
    failed,
    upload,
    backToList,
    moveToMessage,
    commands,
    connectNow,
    inField,
    notify,
    mayAnswer,
    sent,
    cards,
    row,
    shown,
    card,
  };
}

const inRow = (row: ReturnType<ReturnType<typeof setup>["row"]>) =>
  (row.pendingRuntimeRequest?.open ?? []).map(({ id }) => id.replace("ask-user:", ""));

it("closes the card at the press, everywhere, long before the server answers", async () => {
  const finish: Array<() => unknown> = [];
  const { cards, card, row, shown, sent, saved, listed, registry } = setup(() =>
    Effect.promise(() => new Promise((resolve) => finish.push(() => resolve({ sequence: 7 })))),
  );
  cards.answer(thread, card("one"), answers, drafts);
  expect(shown()).toEqual(["two"]);
  expect(inRow(row())).toEqual(["two"]);
  expect(row().pendingRuntimeRequest?.id).toBe("ask-user:two");
  cards.answer(thread, card("two"), { answer: "Keep both" }, {});
  expect(shown()).toEqual([]);
  // Nothing left for the count, the list or the lead's status.
  expect(leadAskKind(row())).toBeNull();

  // Pressed again before anything arrived: one command.
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
  expect(sent.mock.calls[0]![0]).toMatchObject({
    input: { requestId: "ask-user:one", answers },
  });
  finish.forEach((resolve) => resolve());
  await vi.waitFor(() => expect(saved).toEqual([]));
  // Accepted, and the row still lags behind.
  expect(shown()).toEqual([]);
  registry.set(listed, []);
  expect(row().pendingRuntimeRequest).toBeNull();
  expect(sent).toHaveBeenCalledTimes(2);
});

it("brings the card back with its text and the reason when the server refuses", async () => {
  const { cards, card, shown, registry, sent, row } = setup(refusing);
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(shown()).toEqual(["one", "two"]));
  expect(registry.get(cardRefusalAtom("ask-user:one"))).toBe("Not now.");
  expect(registry.get(cardDraftsAtom("ask-user:one"))).toEqual(drafts);
  expect(inRow(row())).toEqual(["one", "two"]);

  sent.mockImplementation(accepted);
  cards.answer(thread, card("one"), answers, drafts);
  expect(registry.get(cardRefusalAtom("ask-user:one"))).toBeNull();
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
  // A new press is a new command, or the server would repeat its refusal.
  expect(sent.mock.calls[0]![0].input.commandId).not.toBe(sent.mock.calls[1]![0].input.commandId);
});

it("sends the answer to where the thread moved, for the card it has there", async () => {
  const { cards, card, registry, listing, listed, sent, saved } = setup(accepted);
  const there = {
    environmentId: EnvironmentId.make("environment-workshop"),
    threadId: ThreadId.make("thread:import:moved"),
  };
  registry.set(listing, {
    archivedAt: null,
    handoff: { state: "departed", handoffId: "move", label: "Workshop", ...there },
  });
  const uuid = "00000000-0000-4000-8000-000000000001";
  registry.set(listed, [uuid]);
  cards.answer(thread, card(uuid), answers, drafts);
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  expect(sent.mock.calls[0]![0]).toMatchObject({
    environmentId: there.environmentId,
    input: {
      threadId: there.threadId,
      requestId: movedRequestId(there.threadId, `ask-user:${uuid}`),
      answers,
    },
  });
  await vi.waitFor(() => expect(saved).toEqual([]));
});

it.each([
  { said: "Dark is an option", notices: 0 },
  { said: "Keep both", notices: 1 },
])("knows what counted where the thread moved: $said", async ({ said, notices }) => {
  const { cards, card, registry, listing, ended, endedThere, notify, saved, sent } = setup(over);
  const threadId = ThreadId.make("thread:import:moved");
  registry.set(listing, {
    archivedAt: null,
    handoff: {
      state: "departed",
      handoffId: "move",
      label: "Workshop",
      environmentId: EnvironmentId.make("environment-workshop"),
      threadId,
    },
  });
  const uuid = "00000000-0000-4000-8000-000000000001";
  registry.set(ended, counted({}, `ask-user:${uuid}`));
  registry.set(endedThere, counted({ answer: said }, movedRequestId(threadId, `ask-user:${uuid}`)));
  vi.useFakeTimers();
  try {
    cards.answer(thread, card(uuid), answers, drafts);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(saved).toHaveLength(notices);
    expect(notify).toHaveBeenCalledTimes(notices);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the card and its text while the list of open questions is incomplete", async () => {
  const asked = Atom.make<KnownRequests | null>(null).pipe(Atom.keepAlive);
  const { cards, card, registry, ended, notify, shown } = setup(refusing, { asked });
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(registry.get(cardRefusalAtom("ask-user:one"))).toBe("Not now."));
  registry.set(asked, { ...requestsFromRow([]), isIncomplete: true });
  expect(shown()).toEqual(["one", "two"]);
  expect(registry.get(cardDraftsAtom("ask-user:one"))).toEqual(drafts);
  expect(notify).not.toHaveBeenCalled();
  registry.set(ended, counted({ answer: "Keep both" }));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
});

it("shows a question again whose dismissal was refused while its thread was not listed", async () => {
  const { cards, card, registry, listing, sent, shown } = setup(refusing);
  registry.set(listing, null);
  cards.answer(thread, card("one"), null, {});
  expect(shown()).toEqual(["two"]);
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(shown()).toEqual(["one", "two"]));
});

it("never brings a card back that was answered before, and says what was not sent", async () => {
  const saved: Array<string> = [];
  const first = setup(over, { saved });
  first.registry.set(first.ended, counted({ answer: "Keep both" }));
  first.cards.answer(thread, first.card("one"), answers, drafts);
  await vi.waitFor(() => expect(first.notify).toHaveBeenCalledTimes(1));
  // The row still lists it, as one from before the answer does.
  expect(first.shown()).toEqual(["two"]);
  expect(inRow(first.row())).toEqual(["two"]);

  // Not seen yet when the app was closed.
  const second = setup(over, { saved });
  second.registry.set(second.ended, counted({ answer: "Keep both" }));
  second.cards.start();
  await vi.waitFor(() => expect(second.notify).toHaveBeenCalledTimes(1));
  expect(second.shown()).toEqual(["two"]);
  const [title, text, closed] = second.notify.mock.calls[0]!;
  expect(title).toBe("Your answer was not sent");
  expect(text).toBe(`Keep both?\n\nDark is an option\n\n${OVER}`);
  closed();
  await vi.waitFor(() => expect(saved).toEqual([]));
  expect(second.shown()).toEqual(["two"]);
  expect(second.sent).not.toHaveBeenCalled();
});

it("takes the card of a refused answer down once its question is answered elsewhere", async () => {
  const { cards, registry, own, ownShown, notify, ended } = setup(refusing);
  registry.set(own, requestsFromRow([open("one")]));
  cards.answer(thread, registry.get(ownShown)!.userCards![0]!, answers, drafts);
  await vi.waitFor(() => expect(registry.get(cardRefusalAtom("ask-user:one"))).toBe("Not now."));
  expect(registry.get(ownShown)!.userCards).toHaveLength(1);
  expect(notify).not.toHaveBeenCalled();
  registry.set(own, requestsFromRow([]));
  registry.set(ended, counted({ answer: "Keep both" }));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect(notify.mock.calls[0]![1]).toBe("Keep both?\n\nDark is an option\n\nNot now.");
  expect(registry.get(ownShown)!.userCards ?? []).toEqual([]);
});

it("drops an answer without a word when the same one had already counted, also after a restart", async () => {
  const unheard: Array<string> = [];
  const away = setup(over, { saved: unheard, connected: false });
  away.cards.answer(thread, away.card("one"), { answer: " Keep both " }, {});
  await vi.waitFor(() => expect(unheard).toHaveLength(1));

  const { cards, registry, ended, sent, saved, notify, shown, written, moveToMessage } = setup(
    over,
    { saved: [...unheard] },
  );
  const runId = cardAnswerRunId({
    thread,
    requestId: RuntimeRequestId.make("ask-user:one"),
    questionId: "answer",
  });
  written.set(runId, { text: "Keep both", files: [] });
  cards.start();
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(registry.get(cardAnswersAtom).refused.size).toBe(1));
  registry.set(ended, counted({ answer: "Keep both" }));
  await vi.waitFor(() => expect(saved).toEqual([]));
  expect(notify).not.toHaveBeenCalled();
  expect(moveToMessage).not.toHaveBeenCalled();
  expect(written.size).toBe(0);
  expect(shown()).toEqual(["two"]);
});

it("tells of an answer when nothing says in time which one counted", async () => {
  vi.useFakeTimers();
  try {
    const { cards, card, notify, shown, saved } = setup(over);
    cards.answer(thread, card("one"), answers, drafts);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(notify).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(["two"]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { said: "Keep both", notices: 1 },
  { said: "Dark is an option", notices: 0 },
])("stops showing a stuck answer once its question is over: $said", async ({ said, notices }) => {
  vi.useFakeTimers();
  try {
    const { cards, card, registry, ended, notify, saved, rowBuilt } = setup(() => Effect.never);
    const late = () => registry.get(cardAnswersAtom).late.length;
    cards.answer(thread, card("one"), answers, drafts);
    await vi.advanceTimersByTimeAsync(5_000);
    // Neither an unknown thread nor an open question ends it.
    expect(late()).toBe(1);
    expect(rowBuilt.mock.calls.length).toBeLessThan(20);
    registry.set(ended, counted());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(late()).toBe(1);
    expect(notify).not.toHaveBeenCalled();

    registry.set(ended, counted({ answer: said }));
    expect(late()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notify).toHaveBeenCalledTimes(notices);
    expect(saved).toHaveLength(notices);
    expect(late()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("one answer that gets no reply holds up no other, says why, and goes out again by hand", async () => {
  vi.useFakeTimers();
  try {
    const { cards, card, sent, registry, connectNow, phase, saved } = setup((target) =>
      (target.input as unknown as { requestId: string }).requestId === "ask-user:one"
        ? Effect.never
        : Effect.succeed({ sequence: 7 }),
    );
    cards.answer(thread, card("one"), answers, drafts);
    cards.answer(thread, card("two"), { answer: "Keep both" }, {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(saved).toHaveLength(1);
    const [late] = registry.get(cardAnswersAtom).late;
    const why = () => registry.get(cards.lateAtom(late!))?.reason;
    expect(why()).toBe("Its server has not confirmed it yet. This device keeps trying.");

    sent.mockImplementation(accepted);
    registry.set(phase, "reconnecting");
    expect(why()).toBe("No connection to its server. It is sent once that is back.");
    cards.sendNow(late!);
    await vi.advanceTimersByTimeAsync(0);
    expect(connectNow).toHaveBeenCalledTimes(1);
    registry.set(phase, "connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveBeenCalledTimes(3);
    expect(sent.mock.calls[2]![0].input.commandId).toBe(late!.commandId);
    expect(saved).toEqual([]);
    expect(registry.get(cards.lateAtom(late!))).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps what another version of the app saved", async () => {
  const files = new Map([["card-answers.json", '{"from":"a newer app"}']]);
  const { cards, card, sent } = setup(accepted, {
    storage: cardAnswerFiles({
      read: async (name) => files.get(name),
      write: async (name, text) => void files.set(name, text),
    }),
  });
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(files.get("card-answers.json")).toBe('{"from":"a newer app"}'));
});

it("tells of a refused answer once its thread leaves the list, until the notice is closed", async () => {
  const { cards, card, registry, listing, notify, saved } = setup(refusing);
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(saved.join()).toContain("refusal"));
  expect(notify).not.toHaveBeenCalled();
  registry.set(listing, { archivedAt: createdAt });
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  const [title, text] = notify.mock.calls[0]!;
  expect(title).toBe("Answer not sent: its thread is not in the list");
  expect(text).toBe(`Keep both?\n\nDark is an option\n\nNot now.`);

  const reopened = setup(refusing, { saved });
  reopened.registry.set(reopened.listing, null);
  reopened.cards.start();
  await vi.waitFor(() => expect(reopened.notify).toHaveBeenCalledTimes(1));
  reopened.notify.mock.calls[0]![2]();
  await vi.waitFor(() => expect(saved).toEqual([]));
});

it("keeps a refused answer over a restart, until the user deals with it", async () => {
  // Sent again after a lost connection, so the server wraps its first refusal.
  const again = refusingWith("Command press-1 was previously rejected: Not now.");
  const saved: Array<string> = [];
  const first = setup(again, { saved });
  first.cards.answer(thread, first.card("one"), answers, drafts);
  await vi.waitFor(() => expect(saved.join()).toContain("refusal"));

  const second = setup(accepted, { saved });
  second.cards.start();
  await vi.waitFor(() =>
    expect(second.registry.get(cardRefusalAtom("ask-user:one"))).toBe("Not now."),
  );
  expect(second.shown()).toEqual(["one", "two"]);
  expect(second.registry.get(cardDraftsAtom("ask-user:one"))).toEqual(drafts);
  second.cards.answer(thread, second.card("one"), null, {});
  await vi.waitFor(() => expect(saved).toEqual([]));
  expect(second.shown()).toEqual(["two"]);
});

it("opens the question again and says so when its server is removed", async () => {
  const { cards, card, shown, notify, saved, sent } = setup(accepted, { connected: false });
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(saved).toHaveLength(1));
  await forgetCardAnswers(environmentId);
  expect(shown()).toEqual(["one", "two"]);
  expect(saved).toEqual([]);
  expect(sent).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(
    "Answers not sent: their server was removed",
    "Keep both?\nDark is an option",
    expect.any(Function),
  );
});

it("moves an agent's own question to a card once its answer was refused", () => {
  const own = { ...open("one"), id: RuntimeRequestId.make("own") };
  const requests = requestsFromRow([own]);
  const refused = {
    ...thread,
    requestId: own.id,
    answers,
    drafts,
    createdAt,
    questions: own.questions,
  } as unknown as CardAnswer;
  const state = {
    answered: new Set<string>(),
    refused: new Map([["own", refused]]),
    late: [],
    undecided: new Map(),
  };
  const shown = openCardRequests(requests, state);
  expect(shown.userInputs).toEqual([]);
  expect(shown.userCards?.map(({ requestId }) => requestId)).toEqual(["own"]);
});

it("does not call a thread done whose row leaves its open questions out", () => {
  const { id, kind } = open("one");
  const pending = { id, kind, createdAt: DateTime.makeUnsafe(createdAt), blocking: false };
  const snapshot = {
    threads: [{ ...v2ThreadShell, pendingRuntimeRequest: pending }],
  } as unknown as OrchestrationV2ShellSnapshot;
  const state = {
    answered: new Set<string>([id]),
    refused: new Map(),
    late: [],
    undecided: new Map(),
  };
  expect(withCardAnswers(snapshot, state)).toBe(snapshot);
});

it("brings the card back when this device may no longer answer", async () => {
  const { cards, card, shown, registry, sent, mayAnswer } = setup(accepted);
  registry.set(mayAnswer, session());
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(shown()).toEqual(["one", "two"]));
  expect(registry.get(cardRefusalAtom("ask-user:one"))).toBe(
    "This connection cannot submit answers.",
  );
  expect(registry.get(cardDraftsAtom("ask-user:one"))).toEqual(drafts);
  expect(sent).not.toHaveBeenCalled();
});

it("shows an answer that waits long, and takes it back", async () => {
  vi.useFakeTimers();
  try {
    const { cards, card, shown, registry, saved, sent, phase } = setup(accepted, {
      connected: false,
    });
    const late = () => registry.get(cardAnswersAtom).late;
    cards.answer(thread, card("one"), answers, drafts);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(late()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(late().map(({ requestId }) => requestId)).toEqual(["ask-user:one"]);
    await cards.takeBack(late()[0]!);
    expect(late()).toEqual([]);
    expect(saved).toEqual([]);
    expect(shown()).toEqual(["one", "two"]);
    expect(registry.get(cardDraftsAtom("ask-user:one"))).toEqual(drafts);
    registry.set(phase, "connected");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps new answers apart while the saved ones cannot be read, and joins them later", async () => {
  const files = new Map<string, string>();
  let broken = false;
  const storage = () =>
    cardAnswerFiles({
      read: async (name) => {
        if (broken && name === "card-answers.json") throw new Error("unreadable");
        return files.get(name);
      },
      write: async (name, text) => void files.set(name, text),
    });
  const offline = () => setup(accepted, { connected: false, storage: storage() });
  const first = offline();
  first.cards.answer(thread, first.card("one"), answers, drafts);
  await vi.waitFor(() => expect(files.size).toBe(1));
  const old = files.get("card-answers.json");

  broken = true;
  const second = offline();
  second.cards.answer(thread, second.card("two"), { answer: "Keep both" }, {});
  await vi.waitFor(() => expect(files.size).toBe(2));
  expect(files.get("card-answers.json")).toBe(old);

  broken = false;
  const third = offline();
  third.cards.start();
  await vi.waitFor(() => expect(third.shown()).toEqual([]));
  third.registry.set(third.phase, "connected");
  await vi.waitFor(() => expect(third.sent).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect([...files.values()]).toEqual(["", ""]));
});

it("does not send an answer that was taken back in another window", async () => {
  vi.useFakeTimers();
  try {
    const keys = new Map<string, string>();
    let blocked = false;
    const shared = () => {
      if (blocked) throw new Error("storage is blocked");
      return {
        get length() {
          return keys.size;
        },
        key: (index: number) => [...keys.keys()][index] ?? null,
        getItem: (key: string) => keys.get(key) ?? null,
        setItem: (key: string, value: string) => void keys.set(key, value),
        removeItem: (key: string) => void keys.delete(key),
      };
    };
    const opened = () => setup(accepted, { connected: false, storage: cardAnswerKeys(shared) });
    const first = opened();
    first.cards.answer(thread, first.card("one"), answers, drafts);
    await vi.advanceTimersByTimeAsync(5_000);
    const second = opened();
    second.cards.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.shown()).toEqual(["two"]);

    await first.cards.takeBack(first.registry.get(cardAnswersAtom).late[0]!);
    second.registry.set(second.phase, "connected");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.sent).not.toHaveBeenCalled();
    expect(second.shown()).toEqual(["one", "two"]);
    expect(keys.size).toBe(0);

    first.cards.answer(thread, first.card("one"), { answer: "Keep both" }, {});
    first.registry.set(first.phase, "connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(first.sent).toHaveBeenCalledTimes(1);

    // Neither one that was never saved nor one that cannot be looked up counts as taken back.
    second.cards.answer(thread, second.card("two"), answers, drafts);
    blocked = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent).toHaveBeenCalledTimes(1);
    second.cards.answer(thread, second.card("one"), answers, drafts);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("sends an answer by itself once the server is back, also after the app was closed", async () => {
  const saved: Array<string> = [];
  const first = setup(accepted, { saved, connected: false });
  first.cards.answer(thread, first.card("one"), answers, drafts);
  await vi.waitFor(() => expect(saved).toHaveLength(1));
  expect(first.shown()).toEqual(["two"]);
  expect(first.sent).not.toHaveBeenCalled();

  const second = setup(accepted, { saved, connected: false });
  second.cards.start();
  await vi.waitFor(() => expect(second.shown()).toEqual(["two"]));
  second.registry.set(second.phase, "connected");
  await vi.waitFor(() => expect(saved).toEqual([]));
  expect(second.sent).toHaveBeenCalledTimes(1);
  expect(second.sent.mock.calls[0]![0]).toMatchObject({
    input: { requestId: "ask-user:one", answers },
  });
});

it("repeats the same command when the connection drops on the way", async () => {
  vi.useFakeTimers();
  try {
    const { cards, card, sent, shown, saved } = setup(accepted);
    sent.mockImplementationOnce(() => Effect.interrupt);
    cards.answer(thread, card("one"), answers, drafts);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(shown()).toEqual(["two"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toHaveBeenCalledTimes(2);
    // The server answers a repeated command with its first outcome, so nothing counts twice.
    expect(sent.mock.calls[1]![0].input.commandId).toBe(sent.mock.calls[0]![0].input.commandId);
    await vi.waitFor(() => expect(saved).toEqual([]));
  } finally {
    vi.useRealTimers();
  }
});

const ownQuestions = (...ids: Array<string>) =>
  requestsFromRow(ids.map((id) => ({ ...open(id), id: RuntimeRequestId.make(id) })));

it("closes a question at the press in its own thread too, and shows the next one", async () => {
  let finish: () => unknown = () => {};
  const { registry, own, ownShown, commands, sent } = setup(() =>
    Effect.promise(() => new Promise((resolve) => (finish = () => resolve({ sequence: 7 })))),
  );
  registry.set(own, ownQuestions("first", "next"));
  const input = { threadId: thread.threadId, requestId: RuntimeRequestId.make("first"), answers };
  const press = () =>
    runAtomCommand(registry, commands.respondToUserInput, { environmentId, input });
  const pressed = press();
  expect(registry.get(ownShown)!.userInputs.map(({ requestId }) => requestId)).toEqual(["next"]);
  expect((await press())._tag).toBe("Failure");
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  expect(sent.mock.calls[0]![0].input).toMatchObject({ requestId: "first", answers });
  finish();
  // The view that asked still gets the server's own reply.
  expect(await pressed).toMatchObject({ _tag: "Success", value: { sequence: 7 } });
  expect(sent).toHaveBeenCalledTimes(1);
});

it("names the files of a refused answer, and does not send them again from its card", async () => {
  const { registry, own, ownShown, commands, sent, cards } = setup(refusingWith("Not now."));
  registry.set(own, ownQuestions("first"));
  const file = {
    type: "file",
    id: "file-1",
    name: "plan.txt",
    mimeType: "text/plain",
    sizeBytes: 3,
  };
  const attachmentsByQuestionId = { answer: [file] } as unknown as UserInputAttachments;
  const modelSelection = { instanceId: ProviderInstanceId.make("off"), model: "gone" };
  const requestId = RuntimeRequestId.make("first");
  const result = await runAtomCommand(registry, commands.respondToUserInput, {
    environmentId,
    input: {
      threadId: thread.threadId,
      requestId,
      answers,
      attachmentsByQuestionId,
      modelSelection,
    },
  });
  expect(result._tag).toBe("Failure");
  expect(registry.get(ownShown)!.userInputs).toEqual([]);
  const [card] = registry.get(ownShown)!.userCards!;
  expect(registry.get(cardRefusalAtom("first"))).toBe("Not now. No longer attached: plan.txt");
  expect(registry.get(cardDraftsAtom("first"))).toEqual(drafts);

  sent.mockImplementation(accepted);
  cards.answer(thread, card!, { answer: "Keep both" }, {});
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
  expect(sent.mock.calls[0]![0].input).toMatchObject({ attachmentsByQuestionId, modelSelection });
  const again = sent.mock.calls[1]![0].input;
  expect(again).toMatchObject({ answers: { answer: "Keep both" } });
  expect(again).not.toHaveProperty("attachmentsByQuestionId");
  expect(again).not.toHaveProperty("modelSelection");
});

const approvalOf = (test: ReturnType<typeof setup>) => {
  const requestId = RuntimeRequestId.make("run-it");
  test.registry.set(test.own, {
    approvals: [
      {
        requestId,
        requestKind: "command",
        createdAt,
        responseCapability: "live",
        detail: "rm -r build",
      },
    ],
    userInputs: [],
  });
  const end = (decision?: ProviderApprovalDecision, status = "resolved") =>
    test.registry.set(test.ended, [
      { id: requestId, status, ...(decision === undefined ? {} : { decision }) },
    ] as unknown as Ended);
  const decide = (decision: ProviderApprovalDecision) =>
    runAtomCommand(test.registry, test.commands.respondToApproval, {
      environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
  return { requestId, end, decide };
};
const overAlready = refusingWith("Runtime request run-it is resolved.");

it("sends one command for two presses on an approval in the same instant", async () => {
  const test = setup(accepted);
  const { decide } = approvalOf(test);
  const results = await Promise.all([decide("accept"), decide("decline")]);
  expect(results.map(({ _tag }) => _tag)).toEqual(["Success", "Failure"]);
  expect(test.sent).toHaveBeenCalledTimes(1);
  expect(test.sent.mock.calls[0]![0].input).toMatchObject({ decision: "accept" });
});

it.each([
  ["approved before", "accept", "resolved", "It was already approved.\n\nrm -r build"],
  ["declined elsewhere", "cancel", "resolved", "It was already declined.\n\nrm -r build"],
  ["ended without a decision", undefined, "cancelled", "It was no longer open.\n\nrm -r build"],
] as const)(
  "says that a decision did not count when it was %s",
  async (_name, earlier, status, text) => {
    const test = setup(overAlready);
    const { end, decide, requestId } = approvalOf(test);
    const pressed = decide("decline");
    // The server's refusal can be here before the thread knows how the request ended.
    await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
    end(earlier, status);
    await pressed;
    expect(test.notify).toHaveBeenCalledExactlyOnceWith(
      "Your decision did not count",
      text,
      expect.any(Function),
    );
    expect(test.registry.get(test.ownShown)!.approvals).toEqual([]);
    expect(test.registry.get(approvalReasonAtom(requestId))).toBeNull();
  },
);

it("says nothing when the same decision had already got through", async () => {
  const test = setup(overAlready);
  const { end, decide } = approvalOf(test);
  end("accept");
  await decide("accept");
  expect(test.notify).not.toHaveBeenCalled();
  expect(test.registry.get(test.ownShown)!.approvals).toEqual([]);
});

it("never sends an approval later than on the connection it was given on", async () => {
  vi.useFakeTimers();
  try {
    let interrupted = 0;
    const { registry, own, ownShown, commands, sent, phase, saved } = setup(() =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted += 1)))),
    );
    const requestId = RuntimeRequestId.make("run-it");
    registry.set(own, {
      approvals: [{ requestId, requestKind: "command", createdAt, responseCapability: "live" }],
      userInputs: [],
    });
    const approve = () =>
      runAtomCommand(registry, commands.respondToApproval, {
        environmentId,
        input: { threadId: thread.threadId, requestId, decision: "accept" },
      });
    const isOpen = () => registry.get(ownShown)!.approvals.length === 1;
    const reason = () => registry.get(approvalReasonAtom(requestId));

    // Lost on the way: open again, and quiet once the connection is back.
    void approve();
    await vi.advanceTimersByTimeAsync(0);
    expect(isOpen()).toBe(false);
    registry.set(phase, "reconnecting");
    await vi.advanceTimersByTimeAsync(0);
    expect([isOpen(), interrupted]).toEqual([true, 1]);
    expect(reason()).toContain("connection was lost");

    void approve();
    await vi.advanceTimersByTimeAsync(0);
    expect(isOpen()).toBe(true);
    expect(reason()).toContain("no connection");
    registry.set(phase, "connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveBeenCalledTimes(1);

    sent.mockImplementationOnce(() => Effect.interrupt);
    await approve();
    expect(isOpen()).toBe(true);
    expect(reason()).toContain("connection was lost");

    // The server takes too long.
    void approve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(isOpen()).toBe(false);
    await vi.advanceTimersByTimeAsync(11_000);
    expect([isOpen(), interrupted]).toEqual([true, 2]);

    sent.mockImplementation(accepted);
    const taken = approve();
    await vi.advanceTimersByTimeAsync(0);
    expect((await taken)._tag).toBe("Success");
    expect([isOpen(), reason()]).toEqual([false, null]);
    // Nothing for a restart to send.
    expect(saved).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("claims nothing about a decision whose outcome the thread does not show in time", async () => {
  vi.useFakeTimers();
  try {
    const test = setup(overAlready);
    const { decide } = approvalOf(test);
    void decide("accept");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(test.notify).toHaveBeenCalledExactlyOnceWith(
      "This was already decided or taken back",
      "Check in the thread whether your decision counted.\n\nrm -r build",
      expect.any(Function),
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["never load", () => new Promise<never>(() => {}), "The server has not confirmed this."],
  ["fail to load", () => Promise.reject(new Error("offline")), "The answer could not be sent."],
] as const)(
  "opens an approval again with a reason when the texts %s",
  async (_name, messages, text) => {
    vi.useFakeTimers();
    try {
      const test = setup(accepted, { messages });
      const { decide, requestId } = approvalOf(test);
      void decide("accept");
      expect(test.registry.get(test.ownShown)!.approvals).toEqual([]);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(test.registry.get(test.ownShown)!.approvals).toHaveLength(1);
      expect(test.registry.get(approvalReasonAtom(requestId))).toContain(text);
      expect(test.sent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

const lead = { environmentId, threadId: ThreadId.make("lead") };
const picture = [
  { type: "image", id: "up-1", name: "logo.png", mimeType: "image/png", sizeBytes: 3 },
] as unknown as UserInputAttachments[string];

/** A question of a thread below the lead, answered in the lead's message box. */
function inBox(run: Run, fromList = false, over: Parameters<typeof setup>[1] = {}) {
  const test = setup(run, over);
  const request = ownQuestions("asked").userInputs[0]!;
  test.registry.set(test.own, ownQuestions("asked"));
  const { requestId } = request;
  const runId = cardAnswerRunId({ thread, requestId, questionId: "answer" });
  const openBox = () =>
    test.cards.openBox(lead, { thread, request, questionId: "answer", fromList });
  const isAsked = () => test.registry.get(test.ownShown)!.userInputs.length === 1;
  const box = () => test.registry.get(cardAnswerBoxAtom(lead));
  return { ...test, request, runId, openBox, isAsked, box };
}

it("answers the thread that asked from the lead's message box, once its images are there", async () => {
  const test = inBox(accepted, true);
  let arrive = (_: Awaited<ReturnType<Deps["box"]["upload"]>>) => {};
  test.upload.mockImplementation(() => new Promise((resolve) => (arrive = resolve)));
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  expect(await test.cards.sendBox(lead)).toBeNull();
  // Closed at the press, back where it came from, and nothing said to be sent.
  expect([test.isAsked(), test.box()]).toEqual([false, null]);
  expect(test.backToList).toHaveBeenCalledExactlyOnceWith(lead);
  await vi.waitFor(() => expect(test.upload).toHaveBeenCalledTimes(1));
  expect(test.upload.mock.calls[0]!.slice(0, 2)).toEqual([test.runId, environmentId]);
  expect(test.sent).not.toHaveBeenCalled();
  arrive({ _tag: "Ready", attachments: picture });
  await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
  expect(test.sent.mock.calls[0]![0].input).toMatchObject({
    threadId: thread.threadId,
    requestId: "asked",
    answers: { answer: "Like this" },
    attachmentsByQuestionId: { answer: picture },
  });
  await vi.waitFor(() => expect(test.written.size).toBe(0));
});

it("sends an image alone, and a picked option together with one", async () => {
  for (const option of [undefined, "Keep both"]) {
    const test = inBox(accepted);
    test.upload.mockResolvedValue({ _tag: "Ready", attachments: picture });
    test.openBox();
    test.written.set(test.runId, { text: "", files: ["logo.png"] });
    if (option === undefined) await test.cards.sendBox(lead);
    else {
      const picked = { answer: { selectedOptionValues: [option] } };
      test.cards.answer(thread, test.request, { answer: option }, picked);
    }
    await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
    expect(test.sent.mock.calls[0]![0].input).toMatchObject({
      answers: { answer: option ?? "" },
      attachmentsByQuestionId: { answer: picture },
    });
    expect(test.box()).toBeNull();
  }
});

it("brings the card back with everything still in the box when an upload fails", async () => {
  const test = inBox(accepted);
  test.upload.mockResolvedValue({ _tag: "Failed", reason: "Too slow." });
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  await test.cards.sendBox(lead);
  await vi.waitFor(() => expect(test.registry.get(cardRefusalAtom("asked"))).toBe("Too slow."));
  expect(test.sent).not.toHaveBeenCalled();
  test.openBox();
  expect(test.written.get(test.runId)).toEqual({ text: "Like this", files: ["logo.png"] });
  // Dealt with, the same content goes out as one answer.
  test.upload.mockResolvedValue({ _tag: "Ready", attachments: picture });
  await test.cards.sendBox(lead);
  await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
});

it("finds an answer on its card, not sent, when the app was closed during its upload", async () => {
  const saved: Array<string> = [];
  const test = inBox(accepted, false, { saved });
  test.upload.mockImplementation(() => new Promise(() => {}));
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  await test.cards.sendBox(lead);
  await vi.waitFor(() => expect(saved.join()).toContain("refusal"));
  const later = setup(accepted, { saved });
  later.registry.set(later.own, ownQuestions("asked"));
  later.cards.start();
  await vi.waitFor(() =>
    expect(later.registry.get(cardRefusalAtom("asked"))).toContain(
      "before its images were uploaded",
    ),
  );
  expect(later.registry.get(cardDraftsAtom("asked")).answer?.customAnswer).toBe("Like this");
  expect(later.sent).not.toHaveBeenCalled();
});

it("never sends what is in the box anywhere else once its question is closed", async () => {
  const test = inBox(accepted);
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: [] });
  test.registry.set(test.own, ownQuestions());
  expect(await test.cards.sendBox(lead)).toContain("not sent");
  expect(test.box()).not.toBeNull();
  expect(test.sent).not.toHaveBeenCalled();
  expect(test.cards.leaveBox(lead)).toBe(true);
  expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(test.runId, lead);
});

it("leaves what was written for a dismissed card in the message box", () => {
  const test = inBox(accepted);
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  test.cards.answer(thread, test.request, null, {});
  expect([test.box(), test.isAsked()]).toEqual([null, false]);
  expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(test.runId, lead);
  expect(test.upload).not.toHaveBeenCalled();
});

it("turns what was written into a message when the question ends elsewhere, answered or not", () => {
  for (const isAnswered of [false, true]) {
    const test = inBox(accepted);
    test.openBox();
    test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
    test.cards.leaveBox(lead);
    const request = { id: "asked", status: "resolved", ...(isAnswered ? { answers: {} } : {}) };
    makeThreadRequestsResolvedAnnouncer(environmentId, thread.threadId)([request] as never);
    expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(test.runId, lead);
  }
});

it("does so too for a card whose thread never loaded, as only its row says", () => {
  const test = inBox(accepted);
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  test.cards.leaveBox(lead);
  expect(test.moveToMessage).not.toHaveBeenCalled();
  test.registry.set(test.own, ownQuestions());
  expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(test.runId, lead);
});

it("shows on the card what a retried recording brings after the box was left", async () => {
  const test = inBox(accepted);
  test.openBox();
  test.failed.add(test.runId);
  test.cards.leaveBox(lead);
  test.written.set(test.runId, { text: "Spoken", files: [] });
  test.failed.clear();
  await vi.waitFor(() =>
    expect(test.registry.get(leftInBoxAtom("asked", "answer"))?.customAnswer).toBe("Spoken"),
  );
});

it("does the same for a question that ends while its box is open and then left with Back", async () => {
  const test = inBox(accepted, true);
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  const goBack = test.cards.presentBox(lead);
  test.registry.set(test.own, ownQuestions());
  goBack();
  test.cards.leaveListed();
  await vi.waitFor(() =>
    expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(test.runId, lead),
  );
  expect([test.box(), test.backToList.mock.calls]).toEqual([null, []]);
});

it("keeps the picked option with its text when an answer comes back, by refusal or by hand", async () => {
  for (const isRefused of [true, false]) {
    let run = isRefused ? refusingWith("Not now.") : accepted;
    const test = inBox((input) => run(input), false, { connected: isRefused });
    const picked = { answer: { selectedOptionValues: ["Keep both"] } };
    test.registry.set(cardDraftsAtom("asked"), picked);
    test.openBox();
    expect(test.registry.get(test.cards.boxPicksAtom(lead))).toBe("Keep both");
    test.written.set(test.runId, { text: "but smaller", files: [] });
    await test.cards.sendBox(lead);
    if (isRefused) {
      await vi.waitFor(() => expect(test.registry.get(cardRefusalAtom("asked"))).toBe("Not now."));
    } else {
      await vi.waitFor(() => expect(test.saved).toHaveLength(1));
      await test.cards.takeBack(decodeCardAnswer(test.saved[0]!)!);
      test.registry.set(test.phase, "connected");
    }
    expect(test.registry.get(cardDraftsAtom("asked")).answer?.selectedOptionValues).toEqual([
      "Keep both",
    ]);
    run = accepted;
    test.sent.mockClear();
    test.openBox();
    expect(test.registry.get(test.cards.boxPicksAtom(lead))).toBe("Keep both");
    expect(test.written.get(test.runId)?.text).toBe("but smaller");
    await test.cards.sendBox(lead);
    await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
    expect(test.sent.mock.calls[0]![0].input).toMatchObject({
      answers: { answer: "Keep both\n\nbut smaller" },
    });
  }
});

it("shows on the card what the last run left in the box, once that is read", async () => {
  let read = () => {};
  const loaded = new Promise<void>((resolve) => (read = resolve));
  const test = inBox(accepted, false, { loaded });
  test.cards.start();
  await Promise.resolve();
  test.written.set(test.runId, { text: "From before", files: [] });
  read();
  await vi.waitFor(() =>
    expect(test.registry.get(leftInBoxAtom("asked", "answer"))?.customAnswer).toBe("From before"),
  );
  expect(test.registry.get(cardDraftsAtom("asked")).answer?.attachmentCount).toBe(1);
});

it("waits for speech on its way into an answer, wherever the user went meanwhile", async () => {
  const test = inBox(accepted, true);
  test.openBox();
  test.recording.add(test.runId);
  // An option now would send the answer without the speech.
  test.cards.answer(thread, test.request, { answer: "Keep both" }, {});
  await vi.waitFor(() => expect(test.notify).toHaveBeenCalledTimes(1));
  expect(test.isAsked()).toBe(true);
  test.cards.leaveBox(lead, { stay: true });
  expect([test.box(), test.backToList.mock.calls]).toEqual([null, []]);
  test.written.set(test.runId, { text: "Spoken", files: [] });
  test.recording.clear();
  await vi.waitFor(() =>
    expect(test.registry.get(leftInBoxAtom("asked", "answer"))?.customAnswer).toBe("Spoken"),
  );
});

it("keeps a half-written answer with its question when the box is left", () => {
  const test = inBox(accepted, true);
  test.registry.set(cardDraftsAtom("asked"), { answer: { customAnswer: "From the card" } });
  test.openBox();
  expect(test.written.get(test.runId)?.text).toBe("From the card");
  test.written.set(test.runId, { text: "From the card", files: ["logo.png"] });
  test.cards.leaveBox(lead);
  // The card says what is there. The text itself stays in one place.
  expect(test.registry.get(leftInBoxAtom("asked", "answer"))).toEqual({
    customAnswer: "From the card",
    attachmentCount: 1,
  });
  expect(test.registry.get(cardDraftsAtom("asked")).answer).toEqual({ attachmentCount: 1 });
  expect([test.box(), test.isAsked()]).toEqual([null, true]);
  expect(test.moveToMessage).not.toHaveBeenCalled();
  expect(test.backToList).toHaveBeenCalledTimes(1);
  test.openBox();
  expect(test.written.get(test.runId)?.text).toBe("From the card");
});

it("sends what a box that was left still holds with an option picked on the card", async () => {
  const test = inBox(accepted);
  test.upload.mockResolvedValue({ _tag: "Ready", attachments: picture });
  test.openBox();
  test.written.set(test.runId, { text: "Like this", files: ["logo.png"] });
  test.cards.leaveBox(lead);
  // What the clients make of a press on an option.
  const picked = { answer: { customAnswer: "", selectedOptionValues: ["Keep both"] } };
  const left = test.registry.get(leftInBoxAtom("asked", "answer"));
  expect(writtenLine(picked.answer, left, String)).toContain("Like this");
  test.cards.answer(thread, test.request, { answer: "Keep both" }, picked);
  await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
  expect(test.sent.mock.calls[0]![0].input).toMatchObject({
    answers: { answer: "Keep both\n\nLike this" },
    attachmentsByQuestionId: { answer: picture },
  });
});

const NOON = Date.UTC(2026, 11, 28, 12);
const FAR = 1_000 * 365 * 24 * 60;
/** An `ask_user` card as its thread's row lists it, and as the thread knows it when loaded. */
function snoozable(isLoaded: boolean) {
  const asked = open("later");
  const { id } = asked;
  const row = Atom.make<{ readonly isOpen: boolean; readonly tags: ReadonlyArray<string> }>({
    isOpen: true,
    tags: [],
  }).pipe(Atom.keepAlive);
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (_ref: typeof thread) =>
        Atom.make((get) => (isLoaded ? requestsFromRow(get(row).isOpen ? [asked] : []) : null)),
      updatedAtAtom: () => Atom.make(isLoaded ? DateTime.makeUnsafe(createdAt) : null),
      stateAtom: () => Atom.make({ status: "live" as const }),
      structureValueAtom: () => Atom.make(isLoaded ? [{ id }] : []) as unknown as Atom.Atom<never>,
    },
    () =>
      Atom.make((get) => {
        const { isOpen, tags } = get(row);
        const pendingRuntimeRequest = isOpen
          ? { id, kind: "user_input", createdAt: DateTime.makeUnsafe(createdAt), open: [asked] }
          : null;
        const snapshot = { threads: [{ ...v2ThreadShell, tags, pendingRuntimeRequest }] };
        return withSnoozedQuestions(
          get,
          snapshot as unknown as OrchestrationV2ShellSnapshot,
          get(cardAnswersAtom),
        );
      }),
  );
  const test = setup(accepted, { asked: openRequestsOf(details).openRequestsAtom(thread) });
  const request = requestsFromRow([asked]).userCards![0]!;
  const runId = cardAnswerRunId({ thread, requestId: id, questionId: "answer" });
  return {
    ...test,
    runId,
    openBox: () =>
      test.cards.openBox(lead, { thread, request, questionId: "answer", fromList: false }),
    /** As it arrives from this device or another one. */
    snooze: (minutes: number) =>
      test.registry.set(row, {
        isOpen: true,
        tags: [snoozeTag(id, NOON + minutes * 60_000, "once")],
      }),
    end: () => test.registry.set(row, { isOpen: false, tags: [] }),
    cards: () => test.registry.get(details.pendingRequestsAtom(thread))?.userCards ?? [],
    left: () => test.registry.get(leftInBoxAtom(id, "answer")),
    isClosed: () => test.registry.get(test.cards.isBoxClosedAtom(lead)),
    leave: () => test.cards.leaveBox(lead),
    send: () => test.cards.sendBox(lead),
  };
}

it.each([true, false])(
  "a snooze keeps a half-written answer with its question (thread loaded: %s)",
  async (isLoaded) => {
    vi.useFakeTimers({ now: NOON });
    try {
      const test = snoozable(isLoaded);
      const text = { customAnswer: "Half an ans", attachmentCount: 0 };
      test.openBox();
      test.written.set(test.runId, { text: text.customAnswer, files: [] });
      test.snooze(5);
      expect(test.cards()).toEqual([]);
      expect(test.isClosed()).toBe(false);
      test.leave();
      expect(test.left()).toEqual(text);

      // Due again, with the text still there. Then away once more, and answered from there.
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(isLoaded ? test.cards().length : 1).toBe(1);
      expect([test.left(), test.moveToMessage.mock.calls]).toEqual([text, []]);
      test.snooze(15);
      test.openBox();
      expect(test.written.get(test.runId)?.text).toBe(text.customAnswer);
      expect(await test.send()).toBeNull();
      vi.useRealTimers();
      await vi.waitFor(() => expect(test.sent).toHaveBeenCalledTimes(1));
      expect(test.sent.mock.calls[0]![0].input).toMatchObject({
        requestId: "ask-user:later",
        answers: { answer: text.customAnswer },
      });
      expect(test.moveToMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps the card of a begun answer, and only that, while the server is away", async () => {
  const asked = open("later");
  const pendingRuntimeRequest = {
    id: asked.id,
    kind: "user_input",
    createdAt: DateTime.makeUnsafe(createdAt),
    open: [asked],
  };
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (_ref: typeof thread) => Atom.make(null),
      stateAtom: () => Atom.make({ status: "cached" as const }),
      updatedAtAtom: () => Atom.make(null),
      structureValueAtom: () => Atom.make(null),
    },
    () =>
      Atom.make({
        threads: [{ ...v2ThreadShell, pendingRuntimeRequest }],
      } as unknown as OrchestrationV2ShellSnapshot),
  );
  const own = openRequestsOf(details).ownRequestsAtom(thread);
  const returns = Atom.make(1).pipe(Atom.keepAlive);
  const offline = { connected: false, returns, loaded: Promise.resolve() };
  const test = setup(accepted, offline);
  const isShown = () => {
    test.registry.update(returns, (count) => count + 1);
    return test.registry.get(own)?.userCards?.length === 1;
  };
  const request = requestsFromRow([asked]).userCards![0]!;
  const runId = cardAnswerRunId({ thread, requestId: asked.id, questionId: "answer" });
  expect(isShown()).toBe(false);
  test.cards.openBox(lead, { thread, request, questionId: "answer", fromList: false });
  expect(isShown()).toBe(true);
  test.written.set(runId, { text: "Half an answer", files: [] });
  test.cards.leaveBox(lead);
  expect(isShown()).toBe(true);
  // Emptied to write it anew. Leaving the box like that gives the answer up.
  test.cards.openBox(lead, { thread, request, questionId: "answer", fromList: false });
  test.written.delete(runId);
  expect(isShown()).toBe(true);
  test.cards.leaveBox(lead);
  expect(isShown()).toBe(false);

  // Started again without a connection, the text is read a moment after the first look.
  const next = setup(accepted, offline);
  next.registry.mount(own);
  next.written.set(runId, { text: "Half an answer", files: [] });
  expect(next.registry.get(own)?.userCards).toEqual([]);
  next.cards.start();
  await vi.waitFor(() => expect(next.registry.get(own)?.userCards).toHaveLength(1));
});

it("keeps a question in the message field while its answer is written anew offline", () => {
  const id = RuntimeRequestId.make("in-field");
  const asked = { ...open("later"), id };
  const isOver = Atom.make(false).pipe(Atom.keepAlive);
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (_ref: typeof thread) => Atom.make<PendingThreadRequests | null>(null),
      stateAtom: () => Atom.make({ status: "cached" as const }),
      updatedAtAtom: () => Atom.make(null),
      structureValueAtom: () => Atom.make(null),
    },
    () =>
      Atom.make((get) => ({
        threads: [
          {
            ...v2ThreadShell,
            pendingRuntimeRequest: get(isOver)
              ? null
              : {
                  id,
                  kind: "user_input",
                  createdAt: DateTime.makeUnsafe(createdAt),
                  open: [asked],
                },
          },
        ],
      })) as unknown as Atom.Atom<OrchestrationV2ShellSnapshot>,
  );
  const returns = Atom.make(1).pipe(Atom.keepAlive);
  const test = setup(accepted, { connected: false, returns });
  const inThread = details.pendingRequestsAtom(thread);
  const isShown = () => {
    test.registry.update(returns, (count) => count + 1);
    return test.registry.get(inThread)?.userInputs.length === 1;
  };
  expect(isShown()).toBe(false);
  for (const customAnswer of ["Only on Fri", "", "Any day"]) {
    test.inField.set(id, { answer: { customAnswer } });
    expect(isShown()).toBe(true);
  }
  // A file alone is an answer too, and taking it off leaves no draft at all.
  test.inField.clear();
  expect(isShown()).toBe(false);
  test.inField.set(id, { answer: { attachmentCount: 1 } });
  expect(isShown()).toBe(true);
  test.inField.clear();
  expect(isShown()).toBe(true);
  test.registry.set(isOver, true);
  expect(isShown()).toBe(false);
});

it("a snoozed question that ends elsewhere still turns what was written into a message", () => {
  const test = snoozable(true);
  test.openBox();
  test.written.set(test.runId, { text: "Half an ans", files: [] });
  test.snooze(FAR);
  test.leave();
  expect(test.moveToMessage).not.toHaveBeenCalled();
  test.end();
  expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(test.runId, lead);
});

it.each([
  ["has not heard of the next question", ["later"], 0],
  ["is older than the snoozed question", [], -60_000],
] as const)("a thread that %s does not end the snoozed one", (_name, known, copiedAfterMs) => {
  vi.useFakeTimers({ now: NOON });
  try {
    const asked = (id: string, minutes: number) => ({
      ...open(id),
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(createdAt) + minutes * 60_000)),
    });
    const later = asked("later", 0);
    const next = asked("next", 5);
    type Asked = typeof later;
    const row = Atom.make<ReadonlyArray<Asked>>([later]).pipe(Atom.keepAlive);
    const tags = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
    const loaded = Atom.make({
      atMs: Date.parse(createdAt) + copiedAfterMs,
      known: known.map((id) => open(id).id),
      asked: known.length === 0 ? [] : [later],
    }).pipe(Atom.keepAlive);
    const details = withOpenRequests(
      {
        pendingRequestsAtom: (_ref: typeof thread) =>
          Atom.make((get) => requestsFromRow(get(loaded).asked)),
        updatedAtAtom: () => Atom.make((get) => DateTime.makeUnsafe(get(loaded).atMs)),
        stateAtom: () => Atom.make({ status: "live" as const }),
        structureValueAtom: () =>
          Atom.make((get) =>
            get(loaded).known.map((id) => ({ id })),
          ) as unknown as Atom.Atom<never>,
      },
      () =>
        Atom.make((get) => {
          const [first] = get(row);
          const pendingRuntimeRequest = first && {
            id: first.id,
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(first.createdAt),
            open: get(row),
          };
          const threads = [
            {
              ...v2ThreadShell,
              tags: get(tags),
              pendingRuntimeRequest: pendingRuntimeRequest ?? null,
            },
          ];
          return withSnoozedQuestions(
            get,
            { threads } as unknown as OrchestrationV2ShellSnapshot,
            get(cardAnswersAtom),
          );
        }),
    );
    const test = setup(accepted, { asked: openRequestsOf(details).openRequestsAtom(thread) });
    const request = requestsFromRow([later]).userCards![0]!;
    const runId = cardAnswerRunId({ thread, requestId: later.id, questionId: "answer" });
    const openBox = () =>
      test.cards.openBox(lead, { thread, request, questionId: "answer", fromList: false });
    openBox();
    test.written.set(runId, { text: "Half an answer", files: [] });

    // From here on it is watched for the end of its question.
    test.cards.leaveBox(lead);
    test.registry.set(tags, [snoozeTag(later.id, NOON + FAR * 60_000, "once")]);
    expect(test.moveToMessage).not.toHaveBeenCalled();
    openBox();
    expect(test.registry.get(test.cards.isBoxClosedAtom(lead))).toBe(false);

    // The list hears of the next question first.
    test.registry.set(row, [later, next]);
    expect(test.registry.get(test.cards.isBoxClosedAtom(lead))).toBe(false);
    test.cards.leaveBox(lead);
    expect(test.moveToMessage).not.toHaveBeenCalled();
    const atMs = Date.parse(next.createdAt);
    test.registry.set(loaded, { atMs, known: [later.id, next.id], asked: [later, next] });
    expect(test.moveToMessage).not.toHaveBeenCalled();

    // Answered elsewhere: the thread says so before the list does.
    test.registry.set(loaded, { atMs, known: [later.id, next.id], asked: [next] });
    expect(test.moveToMessage).toHaveBeenCalledExactlyOnceWith(runId, lead);
  } finally {
    vi.useRealTimers();
  }
});

it("gives back what was written in a thread for a question that was answered elsewhere", async () => {
  const { inField, notify } = setup(accepted);
  const unsent: Array<ReadonlyArray<string>> = [];
  const stop = onThreadRequestsResolved((event) => unsent.push(event.unansweredRequestIds));
  const request = (id: string, answers: Record<string, string | ReadonlyArray<string>>) => ({
    id: RuntimeRequestId.make(id),
    status: "resolved" as const,
    answers,
  });
  inField.set("begun", { q: { customAnswer: "Only on Friday" } });
  // This device sent it, and was closed before it heard back.
  inField.set("sent-here", { q: { customAnswer: "Yes, go" } });
  inField.set("with-picture", { q: { customAnswer: "Yes, go", attachmentCount: 1 } });
  // Each part for itself, and a selection only as a whole.
  inField.set("other-way-round", {
    first: { customAnswer: "Staging" },
    second: { customAnswer: "Production" },
  });
  inField.set("one-of-two", { q: { selectedOptionValues: ["Red"] } });
  inField.set("both", { q: { selectedOptionValues: ["Gold", "Red"] } });
  makeThreadRequestsResolvedAnnouncer(
    thread.environmentId,
    thread.threadId,
  )([
    request("other-way-round", { first: "Production", second: "Staging" }),
    request("one-of-two", { q: ["Red", "Gold"] }),
    request("both", { q: ["Red", "Gold"] }),
    request("begun", { q: "Monday" }),
    request("sent-here", { q: "Yes, go" }),
    request("untouched", { q: "Monday" }),
    request("with-picture", { q: "Yes, go" }),
  ]);
  stop();
  expect(unsent).toEqual([["other-way-round", "one-of-two", "begun", "with-picture"]]);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(4));
  expect(notify.mock.calls[0]?.[1]).toContain("Staging, Production");
  expect(notify.mock.calls[2]?.slice(0, 2)).toEqual([
    "Your answer was not sent",
    "Only on Friday\n\nNot sent: this question was already answered or taken back.",
  ]);
});
