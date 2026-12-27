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
import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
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
import type { CardAnswerStorage } from "./cardAnswerStorage.ts";
import type { EnvironmentShellStatus } from "./environmentShells.ts";
import { createLeadQuickAddOutbox, type SendOutcome } from "./leadQuickAddOutbox.ts";
import type { RespondToThreadUserInputInput } from "../operations/commands.ts";
import { type AnswerTaker, takeAnswers, withoutInstantAnswers } from "./instantAnswers.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";
import { cardDraftsAtom } from "./needsYou.ts";
import {
  normalizeSelectedOptionValues,
  type PendingUserInputDraftAnswer,
} from "./pendingUserInput.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
} from "./threadOutbox.ts";
import type { PendingThreadRequests, ThreadPendingUserInput } from "./threadRequests.ts";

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
      await deps.storage.save([...waiting, ...current().refused.values()]).catch(() => undefined);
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
      const names = attachmentNames(answer).join(", ");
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
    const late = registry.get(outbox.waitingAtom).filter(({ messageId }) => lateIds.has(messageId));
    if (late.length > 0 || current().late.length > 0) update({ late });
  };
  registry.subscribe(outbox.waitingAtom, (waiting) => {
    for (const { messageId } of waiting) {
      if (timed.has(messageId)) continue;
      timed.add(messageId);
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
      setTimeout(() => {
        lateIds.add(messageId);
        showLate();
      }, SHOW_WAIT_AFTER_MS);
    }
    showLate();
  });

  onForgetCardAnswers(async (environmentId) => {
    await outbox.start();
    const gone = [...registry.get(outbox.waitingAtom), ...current().refused.values()].filter(
      (answer) => answer.environmentId === environmentId,
    );
    if (gone.length === 0) return;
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

  return {
    /** Sends what still waited when the app was closed. */
    start: () => void outbox.start(),
    /** Opens the card of an answer that has not left yet again, with what it held. */
    takeBack: async (answer: CardAnswer): Promise<void> => {
      if (!(await outbox.takeBack(answer.messageId))) return;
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
      add(thread, request, {
        answers,
        drafts: Object.fromEntries(
          Object.entries(drafts).map(([key, { selectedOptionValues, customAnswer }]) => [
            key,
            {
              ...(selectedOptionValues === undefined ? {} : { selectedOptionValues }),
              ...(customAnswer === undefined ? {} : { customAnswer }),
            },
          ]),
        ),
      });
    },
  };
}
