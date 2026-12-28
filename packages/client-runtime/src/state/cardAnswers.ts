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
import { type M, mSource, msg } from "gt-i18n";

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
  setCardAnswerBox,
  setLeftInBox,
  withBoxContent,
} from "./cardAnswerBox.ts";
import type { CardAnswerStorage } from "./cardAnswerStorage.ts";
import { threadKey } from "./entities.ts";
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
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "archivedAt"> | null>;
  /** Tells the user what was not sent when no card can. Calls `closed` once they have seen it. */
  readonly notify: (title: string, text: string, closed: () => void) => void;
  /** What was picked on a card. By default `cardDraftsAtom`. */
  readonly cardDrafts?: {
    readonly read: (thread: ScopedThreadRef, requestId: string) => CardDrafts;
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

  const restore =
    deps.restore ??
    (({ requestId, drafts }: CardAnswer) => putBackCardDrafts(registry, requestId, drafts));
  const cardDrafts = deps.cardDrafts ?? {
    read: (_thread, requestId) => registry.get(cardDraftsAtom(requestId)),
    write: (_thread, requestId, drafts) => registry.set(cardDraftsAtom(requestId), { ...drafts }),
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
  const boxRunIds = ({ environmentId, threadId, requestId, questions }: CardAnswer) =>
    questions.map(({ id }) =>
      cardAnswerRunId({ thread: { environmentId, threadId }, requestId, questionId: id }),
    );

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
      const { environmentId, threadId, requestId, commandId, answers } = answer;
      const m = await deps.messages();
      const session = sessionOf(registry.get(deps.sessionStateAtom(environmentId)));
      if (session === null) return { _tag: "Retry" };
      if (!sessionGrantsScope(session, AuthOrchestrationOperateScope)) {
        return { _tag: "Refused", reason: m(msg("This connection cannot submit answers.")) };
      }
      if (deps.storage.isGone?.(answer)) {
        // Taken back in another window, or delivered from there: then the server lists no card.
        restore(answer);
        reopen([requestId]);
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
    drafts: CardDrafts,
  ): void => {
    const { requestId, questions } = request;
    if (current().answered.has(requestId)) return;
    const withFiles = questions.filter(({ id }) => (drafts[id]?.attachmentCount ?? 0) > 0);
    if (withFiles.length === 0) {
      add(thread, request, { answers, drafts: savedDrafts(drafts) });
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
      drafts: savedDrafts(drafts),
      createdAt: request.createdAt,
      questions: questions as CardAnswer["questions"],
    };
    const abort = new AbortController();
    hide([requestId]);
    void (async () => {
      const m = await deps.messages();
      const notUploaded = m(msg("Not sent: its images were not uploaded. Attach them again."));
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
      if (box === undefined) return false;
      const asked = get(deps.pendingRequestsAtom(box.thread));
      // Until its thread has loaded, nothing says that the question is over.
      return (
        asked !== null &&
        ![...asked.userInputs, ...(asked.userCards ?? [])].some(
          ({ requestId }) => requestId === box.requestId,
        )
      );
    }),
  );
  const isBoxClosedAtom = (thread: ScopedThreadRef) => isBoxClosedFamily(threadKey(thread));
  const presented = new Map<string, number>();
  /** The card's drafts with what its boxes hold, or null while an image is still being prepared. */
  const withBoxes = (
    thread: ScopedThreadRef,
    { requestId, questions }: ThreadPendingUserInput,
    drafts: CardDrafts,
  ): CardDrafts | null => {
    const inBoxes: Record<string, PendingUserInputDraftAnswer> = {};
    for (const question of questions) {
      const runId = cardAnswerRunId({ thread, requestId, questionId: question.id });
      if (deps.box.isPreparing(runId)) {
        void deps
          .messages()
          .then((m) =>
            deps.notify(
              m(msg("An image is still being prepared. Try again.")),
              "",
              () => undefined,
            ),
          );
        return null;
      }
      const { text, files } = deps.box.read(runId);
      if (text.trim() === "" && files.length === 0) continue;
      const content = { text, fileCount: files.length };
      inBoxes[question.id] = withBoxContent(question, drafts[question.id], content);
    }
    return { ...drafts, ...inBoxes };
  };
  /** What a box that is left still holds shows on its card, and goes along with an option there. */
  const putOnCard = (runId: RunId) => {
    const asked = cardAnswerRequest(runId);
    if (asked === null) return;
    const { thread, requestId, questionId } = asked;
    const { text, files } = deps.box.read(runId);
    if (text.trim() === "" && files.length === 0) return;
    const drafts = cardDrafts.read(thread, requestId);
    const written = { customAnswer: text, attachmentCount: files.length };
    setLeftInBox(registry, asked, written);
    cardDrafts.write(thread, requestId, {
      ...drafts,
      [questionId]: { ...drafts[questionId], ...written },
    });
  };
  /** The question is over: what was written for it becomes the unsent message of `to`. */
  const moveToMessage = (runId: RunId, to: ScopedThreadRef): boolean => {
    const { text, files } = deps.box.read(runId);
    if (text.trim() === "" && files.length === 0) return false;
    if (registry.get(cardAnswerBoxAtom(to))?.edit.runId === runId) {
      deps.box.stopVoice(runId, to);
      setCardAnswerBox(registry, to, null);
    }
    deps.box.moveToMessage(runId, to);
    return true;
  };
  const closeBox = (box: CardAnswerBox) => {
    deps.box.stopVoice(box.edit.runId, box.box);
    setCardAnswerBox(registry, box.box, null);
    if (box.fromList) deps.box.backToList(box.box);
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
    const { text, files } = deps.box.read(box.edit.runId);
    if (text.trim() === "" && files.length === 0) return null;
    const onCard = cardDrafts.read(box.thread, box.requestId);
    const drafts = withBoxes(box.thread, box.request, onCard);
    if (drafts === null) return null;
    cardDrafts.write(box.thread, box.requestId, drafts);
    const answers = buildPendingUserInputAnswers(box.request.questions, drafts);
    // With more questions on the card, this one is answered and the card goes on.
    if (answers !== null) send(box.thread, box.request, answers, drafts);
    closeBox(box);
    return null;
  };
  /** The X: the box is the thread's again. The answer stays with its question. */
  const leaveBox = (thread: ScopedThreadRef): boolean => {
    const box = registry.get(cardAnswerBoxAtom(thread));
    if (box === null) return false;
    if (registry.get(isBoxClosedAtom(thread)) && moveToMessage(box.edit.runId, thread)) return true;
    putOnCard(box.edit.runId);
    closeBox(box);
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
  // A question that ended elsewhere, while its box is not open. As upstream does with its own
  // field, what was written goes with an answered one and becomes a message for any other.
  onThreadRequestsResolved((ended) => {
    const { environmentId, threadId, pendingRequestIds, unansweredRequestIds } = ended;
    for (const runId of deps.box.runIds()) {
      const asked = cardAnswerRequest(runId);
      if (
        asked?.thread.environmentId === environmentId &&
        asked.thread.threadId === threadId &&
        !pendingRequestIds.some((id) => id === asked.requestId) &&
        !holds(asked.requestId) &&
        boxAnswering(registry.get(cardAnswerBoxesAtom), asked.requestId) === null
      ) {
        if (unansweredRequestIds.some((id) => id === asked.requestId)) {
          if (deps.box.fieldHasText) deps.box.setText(runId, "");
          moveToMessage(runId, asked.thread);
        }
        deps.box.clear(runId);
      }
    }
  });

  return {
    /** Sends what still waited when the app was closed. */
    start: () => {
      for (const runId of deps.box.runIds()) putOnCard(runId);
      void outbox.start();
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
      const box = boxAnswering(registry.get(cardAnswerBoxesAtom), requestId);
      if (answers === null) {
        // Like upstream's own question field: what was written for a dismissed question stays.
        const moved = request.questions.filter(({ id }) => {
          const runId = cardAnswerRunId({ thread, requestId, questionId: id });
          return moveToMessage(runId, box?.questionId === id ? box.box : thread);
        });
        if (moved.length > 0) cardDrafts.write(thread, requestId, {});
        add(thread, request, { answers, drafts: moved.length > 0 ? {} : savedDrafts(drafts) });
        if (moved.some(({ id }) => id === box?.questionId)) return;
      } else {
        const all = withBoxes(thread, request, drafts);
        if (all === null) return;
        cardDrafts.write(thread, requestId, all);
        send(thread, request, buildPendingUserInputAnswers(request.questions, all) ?? answers, all);
      }
      if (box !== null) closeBox(box);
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
      if (before !== null) {
        deps.box.stopVoice(before.edit.runId, box);
        putOnCard(before.edit.runId);
      }
      const { requestId } = request;
      const runId = cardAnswerRunId({ thread, requestId, questionId });
      const drafts = cardDrafts.read(thread, requestId);
      const { customAnswer = "", ...picked } = drafts[questionId] ?? {};
      const inBox = deps.box.read(runId);
      if (customAnswer.trim() !== "" && inBox.text.trim() === "") {
        deps.box.setText(runId, customAnswer);
      }
      // From here on the box has it, or it would be shown and sent twice.
      const { attachmentCount: _inBox, ...onCard } = picked;
      cardDrafts.write(thread, requestId, { ...drafts, [questionId]: onCard });
      setLeftInBox(registry, { requestId, questionId }, {});
      setCardAnswerBox(registry, box, { ...question, requestId });
    },
    sendBox,
    leaveBox,
    /** Whether the question was answered elsewhere or taken back while the box was open. */
    isBoxClosedAtom,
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
          deps.box.stopVoice(box.edit.runId, thread);
          putOnCard(box.edit.runId);
          setCardAnswerBox(registry, thread, null);
        }, 0);
      };
    },
  };
}
