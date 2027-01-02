/**
 * Fork: sends the answers to question cards. An answer waits on the device until the server has it,
 * also over a restart of either. One the server refuses brings the card back with what the user had
 * picked and typed, unless the question is over: then a notice says what was not sent. Either way
 * it stays saved until the user has dealt with it.
 */
import {
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ProviderApprovalDecision,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { thrownErrorMessage } from "../errors/translatable.ts";
import {
  CardAnswer,
  type CardAnswerState,
  cardAnswersAtom,
  onForgetCardAnswers,
} from "./cardAnswerState.ts";
import {
  type AnswerDrafts,
  boxAnswering,
  type CardAnswerBox,
  cardAnswerBoxAtom,
  cardAnswerBoxesAtom,
  cardAnswerRequest,
  cardAnswerRunId,
  handleBoxes,
  joinedAnswer,
  type LeaveOptions,
  pickedLine,
  setCardAnswerBox,
  setLeftInBox,
} from "./cardAnswerBox.ts";
import type { CardAnswerStorage } from "./cardAnswerStorage.ts";
import { threadKey } from "./entities.ts";
import { movedAnswerPlace } from "./movedCardAnswer.ts";
import type { EnvironmentShellStatus } from "./environmentShells.ts";
import { createLeadQuickAddOutbox, type SendOutcome } from "./leadQuickAddOutbox.ts";
import type { RespondToThreadUserInputInput } from "../operations/commands.ts";
import { type AnswerTaker, takeAnswers, withoutInstantAnswers } from "./instantAnswers.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";
import type { KnownRequests } from "./openRequests.ts";
import { isSameAnswer, isSameDraft } from "./sameAnswer.ts";
import { storedQuestionsSource } from "./storedQuestions.ts";
import { handleAnsweredElsewhere } from "./answeredElsewhere.ts";
import { cardDraftsAtom } from "./needsYou.ts";
import {
  buildPendingUserInputAnswers,
  normalizeSelectedOptionValues,
  type PendingUserInputDraftAnswer,
} from "./pendingUserInput.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
} from "./threadOutbox.ts";
import { onThreadRequestsResolved, type ThreadPendingUserInput } from "./threadRequests.ts";

export { approvalReasonAtom, type CardAnswer, cardRefusalAtom } from "./cardAnswerState.ts";
export { cardAnswerFiles, cardAnswerKeys } from "./cardAnswerStorage.ts";

const SHOW_WAIT_AFTER_MS = 4_000;
/** Longer than a busy server takes. After it, the user decides again. */
const APPROVAL_TIMEOUT_MS = 30_000;
/** How long the thread may lag behind the server's word that a request is over. */
const DECISION_LAG_MS = 2_000;
/** How long a thread that is not open may take to load, to see which answer counted. */
const COUNTED_WITHIN_MS = 10_000;

/** The server names the request by its id, which tells the user nothing. */
const isOver = (message: string) =>
  /^Runtime request .+ (?:is \w+|was not found)\.$|already been answered/.test(message);

const attachmentNames = ({ attachmentsByQuestionId = {} }: CardAnswer) =>
  Object.values(attachmentsByQuestionId).flatMap((files) => files.map(({ name }) => name));

/** What the user said, in one line. */
export const cardAnswerText = (answer: CardAnswer): string =>
  [...Object.values(answer.answers ?? {}).flat(), ...attachmentNames(answer)]
    .filter(Boolean)
    .join(", ");

/** What a card or a message field held to give these answers. */
const draftsOf = (
  questions: ThreadPendingUserInput["questions"],
  answers: NonNullable<CardAnswer["answers"]>,
): CardAnswer["drafts"] =>
  Object.fromEntries(
    questions.flatMap((question): Array<[string, CardAnswer["drafts"][string]]> => {
      const answer = answers[question.id];
      if (answer === undefined) return [];
      const picked = normalizeSelectedOptionValues(
        question,
        typeof answer === "string" ? [answer] : answer,
      );
      return typeof answer === "string" && picked.length === 0
        ? [[question.id, { customAnswer: answer }]]
        : [[question.id, { selectedOptionValues: picked }]];
    }),
  );
const isAnswers = Schema.is(CardAnswer.fields.answers);

type Command<Input> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  unknown,
  unknown
>;
type RequestInput = Pick<CardAnswer, "commandId" | "threadId" | "requestId">;

/** Puts back what a card held, unless something new was typed there. */
export function putBackCardDrafts(
  registry: AtomRegistry.AtomRegistry,
  requestId: string,
  drafts: CardAnswer["drafts"],
): void {
  const atom = cardDraftsAtom(requestId);
  if (Object.keys(registry.get(atom)).length === 0) registry.set(atom, drafts);
}

type CardDrafts = Readonly<Record<string, PendingUserInputDraftAnswer>>;

/**
 * `drafts` with what is attached to the request's questions. `emptyKey` is the key of an
 * attachment draft of the request with "" for the question.
 */
export const withAttachedDrafts = (
  drafts: CardDrafts | undefined,
  attached: Readonly<Record<string, { readonly attachmentCount: number }>>,
  emptyKey: string,
): CardDrafts => {
  const prefix = emptyKey.slice(0, -encodeURIComponent('""]').length);
  const held = Object.entries(attached).filter(([key]) => key.startsWith(prefix));
  return { ...Object.fromEntries(held), ...drafts };
};
interface Written {
  /** The option and the text of a question as one answer. */
  readonly joined: CardDrafts;
  /** Both on their own, for the card. */
  readonly apart: CardDrafts;
}
const SETTLE_EVERY_MS = 300;
const TEXTS_WITHIN_MS = 2_000;

const selectRuntimeRequests = (structure: ThreadStructure | null) =>
  structure?.runtimeRequests ?? null;
type EndedRequest = ThreadStructure["runtimeRequests"][number];

export function createCardAnswers(deps: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storage: CardAnswerStorage;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly commands: {
    readonly respondToUserInput: Command<
      RequestInput &
        Pick<RespondToThreadUserInputInput, "attachmentsByQuestionId" | "modelSelection"> & {
          readonly answers: NonNullable<CardAnswer["answers"]>;
        }
    >;
    readonly dismissUserInput: Command<RequestInput>;
  };
  /** What a thread asks, as its own view shows it. */
  // With what the user put away. That is still open, and so is what was written for it.
  readonly pendingRequestsAtom: (thread: ScopedThreadRef) => Atom.Atom<KnownRequests | null>;
  /** The thread's requests with how they ended. */
  readonly structureValueAtom: (
    thread: ScopedThreadRef,
    select: typeof selectRuntimeRequests,
  ) => Atom.Atom<ReturnType<typeof selectRuntimeRequests>>;
  readonly messages: () => Promise<M>;
  readonly threadShellAtom: (
    thread: ScopedThreadRef,
  ) => Atom.Atom<
    | (Pick<EnvironmentThreadShell, "archivedAt"> &
        Partial<Pick<EnvironmentThreadShell, "handoff">>)
    | null
  >;
  /** Tells the user what was not sent when no card can. Calls `closed` once they have seen it. */
  readonly notify: (title: string, text: string, closed: () => void) => void;
  /** What was picked on a card. By default `cardDraftsAtom`. */
  readonly cardDrafts?: {
    readonly atom: (thread: ScopedThreadRef, requestId: string) => Atom.Atom<CardDrafts>;
    readonly write: (thread: ScopedThreadRef, requestId: string, drafts: CardDrafts) => void;
  };
  /** The drafts of the message box, where an answer is written. */
  readonly box: AnswerDrafts;
  /** Puts what the user had said back where the client shows it. By default into the card. */
  readonly restore?: (answer: CardAnswer) => void;
  readonly randomId: () => string;
  /** Connects to a server at once, without waiting for the next try. */
  readonly connectNow: AtomCommand<EnvironmentId, unknown, unknown>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  /** Changes each time the app is back on screen, or its machine awake. */
  readonly returnsAtom: Atom.Atom<number>;
  /** Whether the app is on screen, where it can be in the background. */
  readonly isInView?: () => boolean;
  /** What the user entered for a question in its thread's own message field. */
  readonly threadDrafts: (thread: ScopedThreadRef, requestId: string) => CardDrafts;
}) {
  const { registry } = deps;
  const begunIn = (drafts: CardDrafts) =>
    Object.entries(drafts).filter(
      ([, { customAnswer = "", selectedOptionValues = [], attachmentCount = 0 }]) =>
        customAnswer.trim() !== "" || selectedOptionValues.length > 0 || attachmentCount > 0,
    );
  const begunDrafts = (thread: ScopedThreadRef, requestId: string) =>
    begunIn(deps.threadDrafts(thread, requestId));
  /** English when they do not load: no text may hold up an answer. */
  const loadTexts = (): Promise<M> =>
    Promise.race([
      deps.messages().catch(() => mSource),
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
      new Promise<M>((resolve) => setTimeout(() => resolve(mSource), TEXTS_WITHIN_MS)),
    ]);
  const commands = withoutInstantAnswers(deps.commands);
  // Whoever answered in a thread hears how it went. An interrupt says that this place tells the user.
  const waiting = new Map<MessageId, (outcome: Effect.Effect<unknown>) => void>();
  const tellCaller = (messageId: MessageId, outcome: Effect.Effect<unknown>) => {
    waiting.get(messageId)?.(outcome);
    waiting.delete(messageId);
  };
  const current = () => registry.get(cardAnswersAtom);
  const update = (change: Partial<CardAnswerState>) =>
    registry.set(cardAnswersAtom, { ...current(), ...change });
  const refusedWithout = (requestIds: ReadonlyArray<string>) =>
    new Map([...current().refused].filter(([id]) => !requestIds.includes(id)));
  const hide = (requestIds: ReadonlyArray<string>) =>
    update({
      answered: new Set([...current().answered, ...requestIds]),
      refused: refusedWithout(requestIds),
    });
  const reopen = (requestIds: ReadonlyArray<string>) =>
    update({
      answered: new Set([...current().answered].filter((id) => !requestIds.includes(id))),
    });
  /** Null until the server has said what this device may do. */
  const sessionOf = (result: AsyncResult.AsyncResult<AuthSessionState, unknown>) =>
    result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null);
  const readyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        resolveThreadOutboxDeliveryAction({
          // The server knows best whether the thread is there, and its refusal says why.
          isCreation: true,
          threadExists: false,
          shellStatus: get(deps.shellStatusAtom(environmentId)),
          environmentConnected: get(deps.connectionPhaseAtom(environmentId)) === "connected",
        }) === "send" && sessionOf(get(deps.sessionStateAtom(environmentId))) !== null,
    ),
  );

  const cardDrafts = deps.cardDrafts ?? {
    atom: (_thread, requestId) => cardDraftsAtom(requestId),
    write: (_thread, requestId, drafts) => registry.set(cardDraftsAtom(requestId), { ...drafts }),
  };
  const cardDraftsOf = (thread: ScopedThreadRef, requestId: string): CardDrafts =>
    registry.get(cardDrafts.atom(thread, requestId));
  const isInUse = (runId: RunId) =>
    Object.values(registry.get(cardAnswerBoxesAtom)).some(({ edit }) => edit.runId === runId);
  /** A field that was emptied keeps its "", while one that was never touched has none. */
  const isTouched = (drafts: CardDrafts) =>
    begunIn(drafts).length > 0 ||
    Object.values(drafts).some(({ customAnswer }) => customAnswer !== undefined);
  /** Files leave nothing behind when they are taken off an answer. */
  const hadFiles = new Set<string>();
  /**
   * In the thread's message field, on the card, or in the box that answers the card. Also while it
   * is empty for a moment: without its question, what is typed next would go out as a message.
   */
  const isBegun = (thread: ScopedThreadRef, requestId: string) => {
    const inField = deps.threadDrafts(thread, requestId);
    // A card's files are in its box, and leaving that empty gives the answer up.
    if (
      !isUserCardId(requestId) &&
      Object.values(inField).some(({ attachmentCount = 0 }) => attachmentCount > 0)
    ) {
      hadFiles.add(requestId);
    }
    return (
      hadFiles.has(requestId) ||
      isTouched(inField) ||
      isTouched(cardDraftsOf(thread, requestId)) ||
      boxAnswering(registry.get(cardAnswerBoxesAtom), requestId) !== null
    );
  };
  registry.set(storedQuestionsSource, {
    phaseAtom: deps.connectionPhaseAtom,
    shellStatusAtom: deps.shellStatusAtom,
    connectionStateAtom: deps.connectionStateAtom,
    returnsAtom: deps.returnsAtom,
    isInView: deps.isInView,
    isBegun,
  });
  /**
   * What a box that was left holds shows on its card. The text stays in the box's draft, and the
   * card only counts it as an answer, or it would be there twice.
   */
  const putOnCard = (runId: RunId) => {
    const asked = cardAnswerRequest(runId);
    if (asked === null || isInUse(runId)) return;
    const { thread, requestId, questionId } = asked;
    const { text, files } = deps.box.read(runId);
    if (text.trim() === "" && files.length === 0) return;
    watchLeft(runId);
    setLeftInBox(registry, asked, { customAnswer: text, attachmentCount: files.length });
    const drafts = cardDraftsOf(thread, requestId);
    const { customAnswer: inBox, ...onCard } = drafts[questionId] ?? {};
    const attachmentCount = Math.max(files.length, 1);
    if (inBox === undefined && onCard.attachmentCount === attachmentCount) return;
    cardDrafts.write(thread, requestId, {
      ...drafts,
      [questionId]: { ...onCard, attachmentCount },
    });
  };
  const boxRunIds = ({
    environmentId,
    threadId,
    requestId,
    questions,
  }: Pick<CardAnswer, "environmentId" | "threadId" | "requestId" | "questions">) =>
    questions.map(({ id }) =>
      cardAnswerRunId({ thread: { environmentId, threadId }, requestId, questionId: id }),
    );
  /** The text of a returned answer is taken from the box's draft while that still has it. */
  const restore = (answer: CardAnswer) => {
    const { environmentId, threadId, requestId } = answer;
    const thread = { environmentId, threadId };
    const drafts = Object.fromEntries(
      Object.entries(answer.drafts).map(([questionId, draft]) => {
        const { text, files } = deps.box.read(cardAnswerRunId({ thread, requestId, questionId }));
        if (text.trim() === "" && files.length === 0) return [questionId, draft];
        const { customAnswer: _inBox, ...picked } = draft;
        return [questionId, picked];
      }),
    );
    if (deps.restore) deps.restore({ ...answer, drafts });
    else putBackCardDrafts(registry, requestId, drafts);
    for (const runId of boxRunIds(answer)) putOnCard(runId);
  };
  /** The question stays closed here as well, and a notice says what was not sent. */
  const keepOver = (answer: CardAnswer) => {
    hide([answer.requestId]);
    update({ refused: new Map(current().refused).set(answer.requestId, answer) });
  };
  const bringBack = (answer: CardAnswer) => {
    restore(answer);
    reopen([answer.requestId]);
    update({ refused: new Map(current().refused).set(answer.requestId, answer) });
  };

  /** Where the answer's question is now: its thread may have moved to another machine. */
  const placeOf = (get: <A>(atom: Atom.Atom<A>) => A, answer: CardAnswer) =>
    movedAnswerPlace(answer, (thread) => get(deps.threadShellAtom(thread))?.handoff);
  /** Whether the server says that the question at this place is over. False while that is unknown. */
  const hasEndedAt = (
    get: <A>(atom: Atom.Atom<A>) => A,
    place: ReturnType<typeof placeOf>,
  ): boolean =>
    get(deps.connectionPhaseAtom(place.environmentId)) !== undefined &&
    (get(deps.structureValueAtom(place, selectRuntimeRequests))?.some(
      ({ id, status }) => id === place.requestId && status !== "pending",
    ) ??
      false);
  // Until its thread has loaded, and while it may lack some, nothing says that a question is over.
  const hasEnded = (open: KnownRequests | null, requestId: string): boolean =>
    open !== null &&
    open.isIncomplete !== true &&
    ![...open.userInputs, ...(open.userCards ?? [])].some((asked) => asked.requestId === requestId);
  const isQuestionOver = (get: <A>(atom: Atom.Atom<A>) => A, answer: CardAnswer): boolean => {
    if (answer.refusal?.over === true) return true;
    const open = get(deps.pendingRequestsAtom(answer));
    return open === null || open.isIncomplete === true
      ? hasEndedAt(get, answer)
      : hasEnded(open, answer.requestId);
  };
  /** Refused answers without a card: their question is over, or their thread not in the list. */
  const strandedAtom = Atom.make((get) =>
    [...get(cardAnswersAtom).refused.values()].filter((answer) => {
      if (answer.answers === null) return false;
      // Until it is live, the list may only be behind.
      if (get(deps.shellStatusAtom(answer.environmentId)) !== "live") return false;
      const row = get(deps.threadShellAtom(answer));
      return row === null || row.archivedAt !== null || isQuestionOver(get, answer);
    }),
  );
  handleAnsweredElsewhere((thread, requestId, answers) => {
    // A card has its own way to keep what was written.
    if (isUserCardId(requestId)) return false;
    if (current().answered.has(requestId) || current().refused.has(requestId)) return false;
    const begun = begunDrafts(thread, requestId);
    if (begun.length === 0) return false;
    // Sent from here before a restart, when nothing else knows that any more.
    if (begun.every(([questionId, draft]) => isSameDraft(draft, answers[questionId]))) return false;
    const entered = begun.flatMap(([, { customAnswer = "", selectedOptionValues = [] }]) =>
      [...selectedOptionValues, customAnswer.trim()].filter(Boolean),
    );
    void loadTexts().then((m) =>
      deps.notify(
        m(msg("Your answer was not sent")),
        [entered.join(", "), m(msg("Not sent: this question was already answered or taken back."))]
          .filter(Boolean)
          .join("\n\n"),
        () => {},
      ),
    );
    return true;
  });
  /** A request that the server says is over. Null when this device does not hear how in time. */
  const endedRequest = (thread: ScopedThreadRef, requestId: string, withinMs: number) =>
    Effect.callback<EndedRequest | null>((resume) => {
      const stop = registry.subscribe(
        deps.structureValueAtom(thread, selectRuntimeRequests),
        (requests) => {
          const request = requests?.find(({ id }) => id === requestId);
          if (request !== undefined && request.status !== "pending") {
            resume(Effect.succeed(request));
          }
        },
        { immediate: true },
      );
      return Effect.sync(stop);
    }).pipe(Effect.timeoutOption(withinMs), Effect.map(Option.getOrElse(() => null)));
  /** Whether the server has this very answer, from wherever it came. False when that is unknown. */
  const hasCounted = async (answer: CardAnswer): Promise<boolean> => {
    if (boxRunIds(answer).some((runId) => deps.box.read(runId).files.length > 0)) return false;
    const place = placeOf((atom) => registry.get(atom), answer);
    // Before its thread moved, it may have counted at the old place.
    const places = threadKey(place) === threadKey(answer) ? [answer] : [place, answer];
    const counted = await Promise.all(
      places.map(async (asked) => {
        if (registry.get(deps.connectionPhaseAtom(asked.environmentId)) === undefined) return false;
        const request = await Effect.runPromise(
          endedRequest(asked, asked.requestId, COUNTED_WITHIN_MS),
        );
        return request !== null && isSameAnswer(answer, request.answers);
      }),
    );
    return counted.includes(true);
  };
  const notified = new Set<MessageId>();
  const tell = (answer: CardAnswer) => {
    const { requestId, messageId, refusal } = answer;
    if (notified.has(messageId)) return;
    notified.add(messageId);
    const isHere = () => current().refused.get(requestId)?.messageId === messageId;
    const forget = () => {
      if (!isHere()) return;
      update({ refused: refusedWithout([requestId]) });
      void outbox.resave();
    };
    void (async () => {
      await deps.box.loaded?.().catch(() => undefined);
      const ended = isQuestionOver((atom) => registry.get(atom), answer);
      const isCounted = ended && (await hasCounted(answer));
      if (!isHere()) return;
      if (ended) {
        cardDrafts.write(answer, requestId, {});
        for (const runId of boxRunIds(answer)) {
          if (isCounted) deps.box.clear(runId);
          else if (!isInUse(runId)) moveToMessage(runId);
        }
      }
      if (isCounted) return forget();
      const m = await loadTexts();
      deps.notify(
        ended
          ? m(msg("Your answer was not sent"))
          : m(msg("Answer not sent: its thread is not in the list")),
        [answer.questions[0]?.question, cardAnswerText(answer), refusal?.reason]
          .filter(Boolean)
          .join("\n\n"),
        forget,
      );
    })();
  };

  /** Answers whose files are on their way. They join the queue once the server has them. */
  const uploads = new Map<
    MessageId,
    { readonly answer: CardAnswer; readonly abort: AbortController; readonly toCard: CardAnswer }
  >();
  const toCard = ({ toCard }: { readonly toCard: CardAnswer }) => toCard;

  /** Refused because their question is over. */
  const over = new Set<MessageId>();
  const outbox = createLeadQuickAddOutbox<CardAnswer>({
    registry,
    load: async () => {
      const saved = await deps.storage.load().catch(() => []);
      const waiting = saved.filter(({ refusal }) => refusal === undefined);
      hide(waiting.map(({ requestId }) => requestId));
      for (const answer of saved) {
        if (answer.refusal === undefined || current().answered.has(answer.requestId)) continue;
        if (answer.refusal.over === true) keepOver(answer);
        else bringBack(answer);
      }
      return waiting;
    },
    // Without storage the answer still goes out while the app is open.
    save: async (waiting) => {
      await deps.storage
        // An app closed during an upload finds the answer on its card again, not sent.
        .save([...waiting, ...current().refused.values(), ...[...uploads.values()].map(toCard)])
        .catch(() => undefined);
    },
    readyAtom,
    // Each question for itself: one answer that cannot go out holds up no other.
    lane: ({ environmentId, requestId }) => `${environmentId}:${requestId}`,
    send: async (answer, signal): Promise<SendOutcome> => {
      const { requestId: askedAs, commandId, answers } = answer;
      const { environmentId, threadId, requestId } = placeOf((atom) => registry.get(atom), answer);
      if (
        environmentId !== answer.environmentId &&
        (registry.get(deps.connectionPhaseAtom(environmentId)) === undefined ||
          answer.attachmentsByQuestionId !== undefined)
      ) {
        const m = await loadTexts();
        return {
          _tag: "Refused",
          reason: m(msg("This thread moved to another machine. Answer its question there.")),
        };
      }
      const session = sessionOf(registry.get(deps.sessionStateAtom(environmentId)));
      if (session === null) return { _tag: "Retry" };
      if (!sessionGrantsScope(session, AuthOrchestrationOperateScope)) {
        const m = await loadTexts();
        return { _tag: "Refused", reason: m(msg("This connection cannot submit answers.")) };
      }
      if (deps.storage.isGone?.(answer)) {
        // Taken back in another window, or delivered from there: then the server lists no card.
        restore(answer);
        reopen([askedAs]);
        tellCaller(answer.messageId, Effect.interrupt);
        return { _tag: "Sent" };
      }
      const request = { commandId, threadId, requestId };
      const options = { reportFailure: false, signal };
      const result = await (answers === null
        ? runAtomCommand(
            registry,
            commands.dismissUserInput,
            { environmentId, input: request },
            options,
          )
        : runAtomCommand(
            registry,
            commands.respondToUserInput,
            {
              environmentId,
              input: {
                ...request,
                answers,
                ...(answer.attachmentsByQuestionId === undefined
                  ? {}
                  : { attachmentsByQuestionId: answer.attachmentsByQuestionId }),
                ...(answer.modelSelection === undefined
                  ? {}
                  : { modelSelection: answer.modelSelection }),
              },
            },
            options,
          ));
      if (result._tag !== "Failure") {
        tellCaller(answer.messageId, Effect.succeed(AsyncResult.getOrThrow(result)));
        cardDrafts.write(answer, requestId, {});
        for (const runId of boxRunIds(answer)) deps.box.clear(runId);
        return { _tag: "Sent" };
      }
      const error = Cause.squash(result.cause);
      if (Cause.hasInterrupts(result.cause) || shouldRetryThreadOutboxDelivery(error)) {
        return { _tag: "Retry" };
      }
      const m = await loadTexts();
      // The server answers a command it refused before with that refusal, wrapped.
      const message =
        thrownErrorMessage(error, m)?.replace(/^Command .+? was previously rejected: /, "") ??
        m(msg("The answer could not be sent."));
      if (!isOver(message)) return { _tag: "Refused", reason: message };
      // The question is gone, which is all that taking its card down asks for.
      if (answers === null) return { _tag: "Sent" };
      over.add(answer.messageId);
      return {
        _tag: "Refused",
        reason: m(msg("Not sent: this question was already answered or taken back.")),
      };
    },
    refused: async (answer, said) => {
      const m = await loadTexts();
      tellCaller(answer.messageId, Effect.interrupt);
      // The box still has them, unless the app was closed since.
      const kept = new Set(boxRunIds(answer).flatMap((runId) => deps.box.read(runId).files));
      const names = attachmentNames(answer)
        .filter((name) => !kept.has(name))
        .join(", ");
      const reason =
        names === "" ? said : `${said} ${m(msg`No longer attached: ${{ files: names }}`)}`;
      // Without its thread there is no card for the reason, but the question is still open.
      if (answer.answers === null && registry.get(deps.threadShellAtom(answer)) === null) {
        return reopen([answer.requestId]);
      }
      if (!over.delete(answer.messageId)) return bringBack({ ...answer, refusal: { reason } });
      keepOver({ ...answer, refusal: { reason, over: true } });
    },
    discard: ({ messageId }) => tellCaller(messageId, Effect.interrupt),
  });

  registry.subscribe(strandedAtom, (stranded) => stranded.forEach(tell));

  const timed = new Set<MessageId>();
  const lateIds = new Set<MessageId>();
  const allLateAtom = Atom.make<ReadonlyArray<CardAnswer>>([]).pipe(Atom.keepAlive);
  /** Late ones whose question the server says is over. Not knowing yet is no such word. */
  const endedLateAtom = Atom.make((get) =>
    get(allLateAtom).filter((answer) => hasEndedAt(get, placeOf(get, answer))),
  );
  const showOpenLate = (ended: ReadonlyArray<CardAnswer>) => {
    const late = registry.get(allLateAtom).filter((answer) => !ended.includes(answer));
    const shown = current().late;
    // A thread's row depends on this state, and what is over on the row: only a change ends here.
    if (late.length === shown.length && late.every((answer, at) => answer === shown[at])) return;
    update({ late });
  };
  const showLate = () => {
    registry.set(
      allLateAtom,
      [
        ...registry.get(outbox.waitingAtom),
        ...[...uploads.values()].map(({ answer }) => answer),
      ].filter(({ messageId }) => lateIds.has(messageId)),
    );
    showOpenLate(registry.get(endedLateAtom));
  };
  /** The server said that the question is over, but nothing about this answer to it. */
  const endLate = async ({ messageId }: CardAnswer) => {
    const m = await loadTexts();
    const answer = registry.get(endedLateAtom).find((late) => late.messageId === messageId);
    if (answer === undefined) return;
    const reason = m(msg("Not sent: this question was already answered or taken back."));
    uploads.get(messageId)?.abort.abort();
    uploads.delete(messageId);
    tellCaller(messageId, Effect.interrupt);
    if (answer.answers !== null) keepOver({ ...answer, refusal: { reason, over: true } });
    await outbox.drop(messageId);
    showLate();
  };
  const ending = new Set<MessageId>();
  registry.subscribe(endedLateAtom, (ended) => {
    showOpenLate(ended);
    for (const answer of ended) {
      if (ending.has(answer.messageId)) continue;
      ending.add(answer.messageId);
      // Its own reply may be on the way, and knows best.
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
      setTimeout(() => void endLate(answer), SHOW_WAIT_AFTER_MS);
    }
  });
  const watchLate = (messageId: MessageId) => {
    if (timed.has(messageId)) return;
    timed.add(messageId);
    // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
    setTimeout(() => {
      lateIds.add(messageId);
      showLate();
    }, SHOW_WAIT_AFTER_MS);
  };
  registry.subscribe(outbox.waitingAtom, (waiting) => {
    for (const { messageId } of waiting) watchLate(messageId);
    showLate();
  });

  const wait = (reason: Msg | string, canSend = true) => ({ reason, canSend });
  /** Why an answer still waits, for the user. */
  const lateFamily = Atom.family((messageId: MessageId) =>
    Atom.make((get): { readonly reason: Msg | string; readonly canSend: boolean } | null => {
      const answer = get(cardAnswersAtom).late.find((late) => late.messageId === messageId);
      if (answer === undefined) return null;
      const { environmentId } = answer;
      if (get(deps.connectionPhaseAtom(environmentId)) !== "connected") {
        return wait(msg("No connection to its server. It is sent once that is back."));
      }
      if (uploads.has(messageId)) return wait(msg("Its images are still being uploaded."), false);
      if (sessionOf(get(deps.sessionStateAtom(environmentId))) === null) {
        return wait(msg("Its server has not said yet whether this device may answer."));
      }
      return get(readyAtom(environmentId))
        ? wait(msg("Its server has not confirmed it yet. This device keeps trying."))
        : wait(msg("Its server is still loading. It is sent right after."));
    }),
  );

  onForgetCardAnswers(async (environmentId) => {
    await outbox.start();
    const gone = [
      ...registry.get(outbox.waitingAtom),
      ...current().refused.values(),
      ...[...uploads.values()].map(({ answer }) => answer),
    ].filter((answer) => answer.environmentId === environmentId);
    if (gone.length === 0) return;
    for (const { messageId } of gone) {
      uploads.get(messageId)?.abort.abort();
      uploads.delete(messageId);
    }
    const requestIds = gone.map(({ requestId }) => requestId);
    // The machine can be added again, and then its question is as open as before.
    reopen(requestIds);
    update({ refused: refusedWithout(requestIds) });
    await outbox.forget(environmentId);
    await outbox.resave();
    const said = gone.filter(({ answers }) => answers !== null);
    if (said.length === 0) return;
    const m = await loadTexts();
    deps.notify(
      m(msg("Answers not sent: their server was removed")),
      said
        .map((answer) => [answer.questions[0]?.question, cardAnswerText(answer)].join("\n"))
        .join("\n\n"),
      () => undefined,
    );
  });

  const add = (
    thread: ScopedThreadRef,
    request: Pick<ThreadPendingUserInput, "requestId" | "createdAt" | "questions">,
    said: Pick<CardAnswer, "answers" | "drafts" | "attachmentsByQuestionId" | "modelSelection">,
  ): MessageId => {
    const { requestId } = request;
    const id = deps.randomId();
    const messageId = MessageId.make(id);
    // A refused answer's files and model are not taken over: they may be why it was refused, and a
    // card can neither show nor remove them.
    const { attachmentsByQuestionId, modelSelection } = said;
    hide([requestId]);
    void outbox.add({
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      messageId,
      commandId: CommandId.make(id),
      requestId,
      answers: said.answers,
      ...(attachmentsByQuestionId === undefined ? {} : { attachmentsByQuestionId }),
      ...(modelSelection === undefined ? {} : { modelSelection }),
      drafts: said.drafts,
      createdAt: request.createdAt,
      questions: request.questions as CardAnswer["questions"],
    });
    return messageId;
  };

  const savedDrafts = (drafts: CardDrafts): CardAnswer["drafts"] =>
    Object.fromEntries(
      Object.entries(drafts).map(([key, { selectedOptionValues, customAnswer }]) => [
        key,
        {
          ...(selectedOptionValues === undefined ? {} : { selectedOptionValues }),
          ...(customAnswer === undefined ? {} : { customAnswer }),
        },
      ]),
    );
  /** Closes the card, uploads what the box holds for it, and only then sends. */
  const send = (
    thread: ScopedThreadRef,
    request: ThreadPendingUserInput,
    answers: NonNullable<CardAnswer["answers"]>,
    { joined, apart }: Pick<Written, "joined" | "apart">,
  ): void => {
    const { requestId, questions } = request;
    if (current().answered.has(requestId)) return;
    const withFiles = questions.filter(({ id }) => (joined[id]?.attachmentCount ?? 0) > 0);
    if (withFiles.length === 0) {
      add(thread, request, { answers, drafts: savedDrafts(apart) });
      return;
    }
    const messageId = MessageId.make(deps.randomId());
    const answer: CardAnswer = {
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      messageId,
      commandId: CommandId.make(messageId),
      requestId,
      answers,
      drafts: savedDrafts(apart),
      createdAt: request.createdAt,
      questions: questions as CardAnswer["questions"],
    };
    const abort = new AbortController();
    hide([requestId]);
    void (async () => {
      const m = await loadTexts();
      const notUploaded = m(
        msg(
          "Not sent: the app was closed before its images were uploaded. Check them and answer again.",
        ),
      );
      uploads.set(messageId, {
        answer,
        abort,
        toCard: { ...answer, refusal: { reason: notUploaded } },
      });
      watchLate(messageId);
      await outbox.start();
      await outbox.resave();
      const failed = async (reason: string) => {
        if (abort.signal.aborted) return;
        uploads.delete(messageId);
        bringBack({ ...answer, refusal: { reason } });
        showLate();
        await outbox.resave();
      };
      const attachmentsByQuestionId: Record<string, UserInputAttachments[string]> = {};
      for (const { id } of withFiles) {
        if (registry.get(deps.connectionPhaseAtom(thread.environmentId)) !== "connected") {
          await failed(
            m(msg("Not sent: images need a connection. Your answer is still in the message box.")),
          );
          return;
        }
        const uploaded = await deps.box
          .upload(
            cardAnswerRunId({ thread, requestId, questionId: id }),
            thread.environmentId,
            abort.signal,
          )
          .catch((error: unknown) => ({
            _tag: "Failed" as const,
            reason: thrownErrorMessage(error, m) ?? m(msg("The images could not be uploaded.")),
          }));
        if (abort.signal.aborted) return;
        if (uploaded._tag === "Failed") {
          await failed(uploaded.reason);
          return;
        }
        attachmentsByQuestionId[id] = uploaded.attachments;
      }
      uploads.delete(messageId);
      await outbox.add({ ...answer, attachmentsByQuestionId });
    })();
  };

  const isBoxClosedFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const box = get(cardAnswerBoxesAtom)[key];
      return (
        box !== undefined && hasEnded(get(deps.pendingRequestsAtom(box.thread)), box.requestId)
      );
    }),
  );
  const isBoxClosedAtom = (thread: ScopedThreadRef) => isBoxClosedFamily(threadKey(thread));
  const presented = new Map<string, number>();
  const isEmpty = (runId: RunId) => {
    const { text, files } = deps.box.read(runId);
    return text.trim() === "" && files.length === 0;
  };
  const say = (text: Msg | string) =>
    void loadTexts().then((m) => deps.notify(m(text), "", () => undefined));
  /** A card's answer as it goes out, and as it comes back when it does not count. */
  const written = (
    thread: ScopedThreadRef,
    { requestId, questions }: ThreadPendingUserInput,
    drafts: CardDrafts,
  ): Written | null => {
    const joined: Record<string, PendingUserInputDraftAnswer> = { ...drafts };
    const apart: Record<string, PendingUserInputDraftAnswer> = { ...drafts };
    for (const question of questions) {
      const { id } = question;
      const runId = cardAnswerRunId({ thread, requestId, questionId: id });
      if (deps.box.isPreparing(runId)) {
        say(msg("An image is still being prepared. Try again."));
        return null;
      }
      const { text, files } = deps.box.read(runId);
      const typed = text.trim() || drafts[id]?.customAnswer;
      if (!typed && files.length === 0) continue;
      joined[id] = joinedAnswer(question, drafts[id], { text, fileCount: files.length });
      apart[id] = { ...drafts[id], ...(typed ? { customAnswer: typed } : {}) };
    }
    return { joined, apart };
  };
  /** The thread whose box an answer was written in, for where its text goes in the end. */
  const writtenIn = new Map<RunId, ScopedThreadRef>();
  const isRecording = (runId: RunId) => writtenIn.has(runId) && deps.box.isRecording(runId);
  /** The question is over: what was written for it becomes an unsent message. */
  const moveToMessage = (runId: RunId): boolean => {
    const asked = cardAnswerRequest(runId);
    if (asked === null || (isEmpty(runId) && !deps.box.isPreparing(runId))) return false;
    setLeftInBox(registry, asked, {});
    deps.box.moveToMessage(runId, writtenIn.get(runId) ?? asked.thread);
    return true;
  };
  const settling = new Set<RunId>();
  /**
   * Every way out of a box ends here. While its question is open, what was written shows on the
   * card. After that it becomes a message. Speech and images still on their way are waited for.
   */
  const settle = (runId: RunId): void => {
    const asked = cardAnswerRequest(runId);
    if (asked === null || isInUse(runId) || current().answered.has(asked.requestId)) return;
    if (!isRecording(runId)) {
      if (
        !current().refused.has(asked.requestId) &&
        hasEnded(registry.get(deps.pendingRequestsAtom(asked.thread)), asked.requestId)
      ) {
        return void moveToMessage(runId);
      }
      putOnCard(runId);
      if (!deps.box.isPreparing(runId) && !deps.box.canRetryRecording(runId)) return;
    }
    if (settling.has(runId)) return;
    settling.add(runId);
    // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
    setTimeout(() => {
      settling.delete(runId);
      settle(runId);
    }, SETTLE_EVERY_MS);
  };
  /** The box is the thread's again. */
  const closeBox = (box: CardAnswerBox, options: LeaveOptions = {}) => {
    setCardAnswerBox(registry, box.box, null);
    settle(box.edit.runId);
    if (box.fromList && options.stay !== true) deps.box.backToList(box.box);
  };

  const undecided = (requestId: string, reason: string | null) => {
    const next = new Map(current().undecided);
    if (reason === null) next.delete(requestId);
    else next.set(requestId, reason);
    update({ undecided: next });
  };
  /** How a request ended that the server says is over. Null when this device does not know. */
  const decisionOn = (thread: ScopedThreadRef, requestId: string) =>
    endedRequest(thread, requestId, DECISION_LAG_MS).pipe(
      Effect.map((request): ProviderApprovalDecision | "ended" | null => {
        if (request === null) return null;
        return request.decision ?? (request.status === "resolved" ? null : "ended");
      }),
    );
  /**
   * An approval lets an agent act, so it never waits here: it goes out on the connection it was
   * given on, or the user decides again.
   */
  const approval = Effect.fn("CardAnswers.approval")(function* <A, E>(
    { environmentId, input }: Parameters<AnswerTaker["approval"]>[0],
    plain: Effect.Effect<A, E>,
  ) {
    const { threadId, requestId } = input;
    if (current().answered.has(requestId)) return yield* Effect.interrupt;
    const thread = { environmentId, threadId };
    const asked = registry
      .get(deps.pendingRequestsAtom(thread))
      ?.approvals.find((open) => open.requestId === requestId);
    const phaseAtom = deps.connectionPhaseAtom(environmentId);
    const connected = registry.get(phaseAtom) === "connected";
    // Before anything that takes time, or a second press in that moment is sent as well.
    if (connected) hide([requestId]);
    undecided(requestId, null);
    let over = false;
    // English until the texts are here, which can fail or take forever.
    let m: M = mSource;
    let reason = (to: M) =>
      connected
        ? to(msg("The connection was lost before this was confirmed. Decide again."))
        : to(msg("Not sent: there is no connection. Decide again later."));
    return yield* Effect.gen(function* () {
      const texts = Effect.promise(deps.messages).pipe(
        Effect.map((loaded) => {
          m = loaded;
        }),
        Effect.catchCause(() => {
          if (connected) reason = (to) => to(msg("The answer could not be sent."));
          return Effect.interrupt;
        }),
      );
      const lost = Effect.callback<never>((resume) => {
        const stop = registry.subscribe(
          phaseAtom,
          (phase) => {
            if (phase !== "connected") resume(Effect.interrupt);
          },
          { immediate: true },
        );
        return Effect.sync(stop);
      });
      const late = Effect.sleep(APPROVAL_TIMEOUT_MS).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (connected) {
              reason = (to) =>
                to(msg("The server has not confirmed this. Decide again if it is still open."));
            }
            return Effect.interrupt;
          }),
        ),
      );
      const sent = yield* Effect.exit(
        Effect.raceFirst(
          Effect.andThen(texts, connected ? plain : Effect.interrupt),
          connected ? Effect.raceFirst(lost, late) : late,
        ),
      );
      if (sent._tag === "Success") {
        over = true;
        return sent.value;
      }
      const error = Cause.squash(sent.cause);
      // The request can end a moment before the connection says so.
      if (Cause.hasInterrupts(sent.cause) || shouldRetryThreadOutboxDelivery(error)) {
        return yield* Effect.interrupt;
      }
      const message = thrownErrorMessage(error, m) ?? m(msg("The answer could not be sent."));
      if (!isOver(message)) {
        reason = () => message;
        return yield* Effect.interrupt;
      }
      // Its panel is gone for good, and an earlier decision may have been the opposite one.
      over = true;
      const decision = yield* decisionOn(thread, requestId);
      if (decision === input.decision) return yield* Effect.interrupt;
      const how =
        decision === null
          ? m(msg("Check in the thread whether your decision counted."))
          : decision === "ended"
            ? m(msg("It was no longer open."))
            : decision === "decline" || decision === "cancel"
              ? m(msg("It was already declined."))
              : m(msg("It was already approved."));
      deps.notify(
        decision === null
          ? m(msg("This was already decided or taken back"))
          : m(msg("Your decision did not count")),
        [how, asked?.detail?.slice(0, 300)].filter(Boolean).join("\n\n"),
        () => undefined,
      );
      return yield* Effect.interrupt;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (over) return;
          reopen([requestId]);
          undecided(requestId, reason(m));
        }),
      ),
    );
  });
  takeAnswers({
    question: <A, E>(
      { environmentId, input }: Parameters<AnswerTaker["question"]>[0],
      plain: Effect.Effect<A, E>,
    ) =>
      Effect.suspend((): Effect.Effect<A, E> => {
        const { threadId, requestId, answers = null } = input;
        if (current().answered.has(requestId)) return Effect.interrupt;
        const thread = { environmentId, threadId };
        const asked = registry.get(deps.pendingRequestsAtom(thread));
        const request = [...(asked?.userInputs ?? []), ...(asked?.userCards ?? [])].find(
          (open) => open.requestId === requestId,
        );
        if (request === undefined || !isAnswers(answers)) return plain;
        const { attachmentsByQuestionId, modelSelection } = input;
        return Effect.callback<A, E>((resume) => {
          const messageId = add(thread, request, {
            answers,
            drafts: answers === null ? {} : draftsOf(request.questions, answers),
            attachmentsByQuestionId,
            modelSelection,
          });
          waiting.set(messageId, (outcome) => resume(outcome as Effect.Effect<A>));
          return Effect.sync(() => void waiting.delete(messageId));
        });
      }),
    approval,
  });

  /** The box's send button. Resolves to why it sent nothing, or null. */
  const sendBox = async (thread: ScopedThreadRef): Promise<string | null> => {
    const box = registry.get(cardAnswerBoxAtom(thread));
    if (box === null) return null;
    if (registry.get(isBoxClosedAtom(thread))) {
      const m = await loadTexts();
      return m(msg("This question is closed, so your answer was not sent. It is still here."));
    }
    if (isEmpty(box.edit.runId) && !deps.box.isPreparing(box.edit.runId)) return null;
    const onCard = cardDraftsOf(box.thread, box.requestId);
    const answer = written(box.thread, box.request, onCard);
    if (answer === null) return null;
    const answers = buildPendingUserInputAnswers(box.request.questions, answer.joined);
    // With more questions on the card, this one is answered and the card goes on.
    if (answers !== null) send(box.thread, box.request, answers, answer);
    closeBox(box);
    return null;
  };
  /** The X. What was written stays with its question, or in the box as a message once that is over. */
  const leaveBox = (thread: ScopedThreadRef, options?: LeaveOptions): boolean => {
    const box = registry.get(cardAnswerBoxAtom(thread));
    if (box === null) return false;
    const { runId } = box.edit;
    const isWritten = !isEmpty(runId) || deps.box.isPreparing(runId) || isRecording(runId);
    // The message it becomes is here, not behind the list.
    closeBox(box, registry.get(isBoxClosedAtom(thread)) && isWritten ? { stay: true } : options);
    return true;
  };
  handleBoxes({ send: sendBox, leave: leaveBox });
  /** Whether an answer to this request is still on its way. */
  const holds = (requestId: string): boolean =>
    [
      ...registry.get(outbox.waitingAtom),
      ...[...uploads.values()].map(({ answer }) => answer),
    ].some((answer) => answer.requestId === requestId);
  /**
   * A question that ended elsewhere, while its box is not open. An answer of this device takes its
   * draft along once the server has it.
   */
  const endLeft = (runId: RunId, requestId: string) => {
    // A refused answer takes along what was written for it, once it is clear whether it counted.
    if (current().refused.has(requestId)) return;
    if (holds(requestId) || isInUse(runId) || isRecording(runId)) return;
    if (!moveToMessage(runId)) deps.box.clear(runId);
  };
  onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
    for (const runId of deps.box.runIds()) {
      const asked = cardAnswerRequest(runId);
      if (
        asked?.thread.environmentId === environmentId &&
        asked.thread.threadId === threadId &&
        !pendingRequestIds.some((id) => id === asked.requestId)
      ) {
        endLeft(runId, asked.requestId);
      }
    }
  });
  const watched = new Map<RunId, () => void>();
  /**
   * A lead shows the card of a thread that is not loaded, so nothing above tells that its question
   * ended. Watching what it asks loads it once its row in the list no longer has the question.
   */
  function watchLeft(runId: RunId): void {
    const asked = cardAnswerRequest(runId);
    if (asked === null || watched.has(runId)) return;
    let stop = () => {};
    watched.set(runId, () => stop());
    stop = registry.subscribe(
      deps.pendingRequestsAtom(asked.thread),
      (open) => {
        if (!hasEnded(open, asked.requestId) || current().answered.has(asked.requestId)) return;
        endLeft(runId, asked.requestId);
        if (deps.box.runIds().includes(runId)) return;
        watched.get(runId)?.();
        watched.delete(runId);
      },
      { immediate: true },
    );
    if (!watched.has(runId)) stop();
  }
  const boxPicksFamily = Atom.family((key: string) =>
    Atom.make((get): string => {
      const box = get(cardAnswerBoxesAtom)[key];
      if (box === undefined) return "";
      return pickedLine(get(cardDrafts.atom(box.thread, box.requestId))[box.questionId]);
    }),
  );

  return {
    /** Sends what still waited when the app was closed. */
    start: () => {
      void outbox.start();
      void (deps.box.loaded?.() ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          deps.box.runIds().forEach(putOnCard);
          // Their cards stay without the server's word, which was decided before they were read.
          registry.update(
            storedQuestionsSource,
            (source) => source && { ...source, isBegun: (...asked) => isBegun(...asked) },
          );
        });
    },
    /** Opens the card of an answer that has not left yet again, with what it held. */
    takeBack: async (answer: CardAnswer): Promise<void> => {
      const upload = uploads.get(answer.messageId);
      if (upload !== undefined) {
        upload.abort.abort();
        uploads.delete(answer.messageId);
        showLate();
        void outbox.resave();
      } else if (!(await outbox.takeBack(answer.messageId))) return;
      restore(answer);
      reopen([answer.requestId]);
      tellCaller(answer.messageId, Effect.interrupt);
    },
    /** Why an answer still waits, and whether `sendNow` can help. */
    lateAtom: ({ messageId }: CardAnswer) => lateFamily(messageId),
    /** Connects anew when needed, and sends at once what may have left before. */
    sendNow: ({ environmentId, messageId }: CardAnswer): void => {
      if (registry.get(deps.connectionPhaseAtom(environmentId)) !== "connected") {
        void runAtomCommand(registry, deps.connectNow, environmentId, { reportFailure: false });
      }
      outbox.sendNow(messageId);
    },
    /** Closes the card at once. A second press finds it closed and sends nothing. */
    answer: (
      thread: ScopedThreadRef,
      request: ThreadPendingUserInput,
      answers: CardAnswer["answers"],
      drafts: Readonly<Record<string, PendingUserInputDraftAnswer>>,
    ): void => {
      const { requestId } = request;
      if (current().answered.has(requestId)) return;
      const { environmentId, threadId } = thread;
      const runIds = boxRunIds({
        environmentId,
        threadId,
        requestId,
        questions: request.questions as CardAnswer["questions"],
      });
      if (runIds.some(isRecording)) {
        say(msg("Your recording is not finished yet. Stop it first."));
        return;
      }
      const box = boxAnswering(registry.get(cardAnswerBoxesAtom), requestId);
      if (answers !== null) {
        const answer = written(thread, request, drafts);
        if (answer === null) return;
        const { joined } = answer;
        send(
          thread,
          request,
          buildPendingUserInputAnswers(request.questions, joined) ?? answers,
          answer,
        );
        if (box !== null) closeBox(box);
        return;
      }
      if (box !== null) setCardAnswerBox(registry, box.box, null);
      // Like upstream's own question field: what was written for a dismissed question stays.
      const isMoved = runIds.filter(moveToMessage).length > 0;
      if (isMoved) cardDrafts.write(thread, requestId, {});
      add(thread, request, { answers, drafts: isMoved ? {} : savedDrafts(drafts) });
      if (box?.fromList && !isMoved) deps.box.backToList(box.box);
    },
    /**
     * "Answer manually": the message box of `box` answers this question until it is sent or left.
     * What was typed for it before is in it again, wherever that was.
     */
    openBox: (
      box: ScopedThreadRef,
      question: Pick<CardAnswerBox, "thread" | "request" | "questionId" | "fromList">,
    ): void => {
      const { thread, request, questionId } = question;
      const before = registry.get(cardAnswerBoxAtom(box));
      if (before !== null) closeBox(before, { stay: true });
      const { requestId } = request;
      const runId = cardAnswerRunId({ thread, requestId, questionId });
      writtenIn.set(runId, box);
      const drafts = cardDraftsOf(thread, requestId);
      const { customAnswer = "", ...picked } = drafts[questionId] ?? {};
      if (customAnswer.trim() !== "" && deps.box.read(runId).text.trim() === "") {
        deps.box.setText(runId, customAnswer);
      }
      // From here on the box has it, or it would be shown and sent twice. A picked option stays.
      const { attachmentCount: _inBox, ...onCard } = picked;
      cardDrafts.write(thread, requestId, { ...drafts, [questionId]: onCard });
      setLeftInBox(registry, { requestId, questionId }, {});
      setCardAnswerBox(registry, box, { ...question, requestId });
    },
    sendBox,
    leaveBox,
    /** Whether the question was answered elsewhere or taken back while the box was open. */
    isBoxClosedAtom,
    /** The options picked on the card, which go along with what the box holds. */
    boxPicksAtom: (thread: ScopedThreadRef) => boxPicksFamily(threadKey(thread)),
    /** Call when the list is on screen again: its thread may be open below it as well. */
    leaveListed: (): void => {
      for (const box of Object.values(registry.get(cardAnswerBoxesAtom))) {
        if (box.fromList) closeBox(box, { stay: true });
      }
    },
    /** Call while a box that was opened from the list is on screen. Leaving it ends the answering. */
    presentBox: (thread: ScopedThreadRef): (() => void) => {
      const key = threadKey(thread);
      presented.set(key, (presented.get(key) ?? 0) + 1);
      return () => {
        presented.set(key, (presented.get(key) ?? 1) - 1);
        // React may mount the same view again at once.
        // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
        setTimeout(() => {
          const box = registry.get(cardAnswerBoxAtom(thread));
          if (presented.get(key) !== 0 || box === null || !box.fromList) return;
          closeBox(box, { stay: true });
        }, 0);
      };
    },
  };
}
