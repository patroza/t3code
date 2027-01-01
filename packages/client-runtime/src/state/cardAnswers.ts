/**
 * Fork: sends the answers to question cards. An answer waits on the device until the server has it,
 * also over a restart of either. One the server refuses brings the card back with what the user had
 * picked and typed, even when the question itself is gone by then, and stays saved until the user
 * has dealt with it.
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
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg, type Msg } from "gt-i18n";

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
import {
  onThreadRequestsResolved,
  type PendingThreadRequests,
  type ThreadPendingUserInput,
} from "./threadRequests.ts";

export { approvalReasonAtom, type CardAnswer, cardRefusalAtom } from "./cardAnswerState.ts";
export { cardAnswerFiles, cardAnswerKeys } from "./cardAnswerStorage.ts";

const SHOW_WAIT_AFTER_MS = 4_000;
/** Longer than a busy server takes. After it, the user decides again. */
const APPROVAL_TIMEOUT_MS = 30_000;
/** How long the thread may lag behind the server's word that a request is over. */
const DECISION_LAG_MS = 2_000;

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
interface Written {
  /** The option and the text of a question as one answer. */
  readonly joined: CardDrafts;
  /** Both on their own, for the card. */
  readonly apart: CardDrafts;
}
const SETTLE_EVERY_MS = 300;

const selectRuntimeRequests = (structure: ThreadStructure | null) =>
  structure?.runtimeRequests ?? null;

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
  readonly pendingRequestsAtom: (
    thread: ScopedThreadRef,
  ) => Atom.Atom<PendingThreadRequests | null>;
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
}) {
  const { registry } = deps;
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
  const bringBack = (answer: CardAnswer) => {
    restore(answer);
    reopen([answer.requestId]);
    update({ refused: new Map(current().refused).set(answer.requestId, answer) });
  };

  /** Refused answers without a card, because their thread is not in the list, or no longer. */
  const strandedAtom = Atom.make((get) =>
    [...get(cardAnswersAtom).refused.values()].filter((answer) => {
      if (answer.answers === null) return false;
      // Until it is live, the list may only be behind.
      if (get(deps.shellStatusAtom(answer.environmentId)) !== "live") return false;
      const row = get(deps.threadShellAtom(answer));
      return row === null || row.archivedAt !== null;
    }),
  );
  const notified = new Set<MessageId>();
  const tell = (answer: CardAnswer) => {
    const { requestId, messageId, refusal } = answer;
    if (notified.has(messageId)) return;
    notified.add(messageId);
    void deps.messages().then((m) =>
      deps.notify(
        m(msg("Answer not sent: its thread is not in the list")),
        [answer.questions[0]?.question, cardAnswerText(answer), refusal?.reason]
          .filter(Boolean)
          .join("\n\n"),
        () => {
          if (current().refused.get(requestId) !== answer) return;
          update({ refused: refusedWithout([requestId]) });
          void outbox.resave();
        },
      ),
    );
  };

  /** Answers whose files are on their way. They join the queue once the server has them. */
  const uploads = new Map<
    MessageId,
    { readonly answer: CardAnswer; readonly abort: AbortController; readonly toCard: CardAnswer }
  >();
  const toCard = ({ toCard }: { readonly toCard: CardAnswer }) => toCard;

  const outbox = createLeadQuickAddOutbox<CardAnswer>({
    registry,
    load: async () => {
      const saved = await deps.storage.load().catch(() => []);
      const waiting = saved.filter(({ refusal }) => refusal === undefined);
      hide(waiting.map(({ requestId }) => requestId));
      for (const answer of saved) {
        if (answer.refusal !== undefined && !current().answered.has(answer.requestId)) {
          bringBack(answer);
        }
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
    send: async (answer, signal): Promise<SendOutcome> => {
      const { requestId: askedAs, commandId, answers } = answer;
      const { environmentId, threadId, requestId } = movedAnswerPlace(
        answer,
        (thread) => registry.get(deps.threadShellAtom(thread))?.handoff,
      );
      const m = await deps.messages();
      if (
        environmentId !== answer.environmentId &&
        (registry.get(deps.connectionPhaseAtom(environmentId)) === undefined ||
          answer.attachmentsByQuestionId !== undefined)
      ) {
        return {
          _tag: "Refused",
          reason: m(msg("This thread moved to another machine. Answer its question there.")),
        };
      }
      const session = sessionOf(registry.get(deps.sessionStateAtom(environmentId)));
      if (session === null) return { _tag: "Retry" };
      if (!sessionGrantsScope(session, AuthOrchestrationOperateScope)) {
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
      // The server answers a command it refused before with that refusal, wrapped.
      const message =
        thrownErrorMessage(error, m)?.replace(/^Command .+? was previously rejected: /, "") ??
        m(msg("The answer could not be sent."));
      if (!isOver(message)) return { _tag: "Refused", reason: message };
      // The question is gone, which is all that taking its card down asks for.
      if (answers === null) return { _tag: "Sent" };
      return {
        _tag: "Refused",
        reason: m(msg("Not sent: this question was already answered or taken back.")),
      };
    },
    refused: async (answer, said) => {
      const m = await deps.messages();
      tellCaller(answer.messageId, Effect.interrupt);
      // The box still has them, unless the app was closed since.
      const kept = new Set(boxRunIds(answer).flatMap((runId) => deps.box.read(runId).files));
      const names = attachmentNames(answer)
        .filter((name) => !kept.has(name))
        .join(", ");
      const reason =
        names === "" ? said : `${said} ${m(msg`No longer attached: ${{ files: names }}`)}`;
      if (answer.answers === null && registry.get(deps.threadShellAtom(answer)) === null) return;
      bringBack({ ...answer, refusal: { reason } });
    },
    discard: ({ messageId }) => tellCaller(messageId, Effect.interrupt),
  });

  registry.subscribe(strandedAtom, (stranded) => stranded.forEach(tell));

  const timed = new Set<MessageId>();
  const lateIds = new Set<MessageId>();
  const showLate = () => {
    const late = [
      ...registry.get(outbox.waitingAtom),
      ...[...uploads.values()].map(({ answer }) => answer),
    ].filter(({ messageId }) => lateIds.has(messageId));
    if (late.length > 0 || current().late.length > 0) update({ late });
  };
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
    const m = await deps.messages();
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
      const m = await deps.messages();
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

  // Until its thread has loaded, nothing says that a question is over.
  const hasEnded = (open: PendingThreadRequests | null, requestId: string): boolean =>
    open !== null &&
    ![...open.userInputs, ...(open.userCards ?? [])].some((asked) => asked.requestId === requestId);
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
    void deps.messages().then((m) => deps.notify(m(text), "", () => undefined));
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
    Effect.callback<ProviderApprovalDecision | "ended" | null>((resume) => {
      const stop = registry.subscribe(
        deps.structureValueAtom(thread, selectRuntimeRequests),
        (requests) => {
          const request = requests?.find(({ id }) => id === requestId);
          if (request === undefined || request.status === "pending") return;
          const ended = request.status === "resolved" ? null : "ended";
          resume(Effect.succeed(request.decision ?? ended));
        },
        { immediate: true },
      );
      return Effect.sync(stop);
    }).pipe(Effect.timeoutOption(DECISION_LAG_MS), Effect.map(Option.getOrElse(() => null)));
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
      const m = await deps.messages();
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
  /** Whether an answer to this request is still on its way, or came back. */
  const holds = (requestId: string): boolean =>
    current().refused.has(requestId) ||
    [
      ...registry.get(outbox.waitingAtom),
      ...[...uploads.values()].map(({ answer }) => answer),
    ].some((answer) => answer.requestId === requestId);
  /**
   * A question that ended elsewhere, while its box is not open. An answer of this device takes its
   * draft along once the server has it.
   */
  const endLeft = (runId: RunId, requestId: string) => {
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
        .then(() => deps.box.runIds().forEach(putOnCard));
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
