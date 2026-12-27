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
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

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
import type { EnvironmentThreadShell } from "./models.ts";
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
    refused: (answer, said) => {
      tellCaller(answer.messageId, Effect.interrupt);
      const names = attachmentNames(answer).join(", ");
      const reason = names === "" ? said : `${said} (${names})`;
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
    // A card has no place for these, so what the refused answer had stays with the question.
    const before = current().refused.get(requestId);
    const { attachmentsByQuestionId = before?.attachmentsByQuestionId } = said;
    const { modelSelection = before?.modelSelection } = said;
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
  /**
   * An approval lets an agent act, so it never waits here: it goes out on the connection it was
   * given on, or the user decides again.
   */
  const approval = Effect.fn("CardAnswers.approval")(function* <A, E>(
    { environmentId, input }: Parameters<AnswerTaker["approval"]>[0],
    plain: Effect.Effect<A, E>,
  ) {
    const { requestId } = input;
    if (current().answered.has(requestId)) return yield* Effect.interrupt;
    const m = yield* Effect.promise(deps.messages);
    const phaseAtom = deps.connectionPhaseAtom(environmentId);
    if (registry.get(phaseAtom) !== "connected") {
      undecided(requestId, m(msg("Not sent: there is no connection. Decide again later.")));
      return yield* Effect.interrupt;
    }
    undecided(requestId, null);
    hide([requestId]);
    const lostReason = m(msg("The connection was lost before this was confirmed. Decide again."));
    const lost = Effect.callback<string>((resume) => {
      const stop = registry.subscribe(phaseAtom, (phase) => {
        if (phase !== "connected") resume(Effect.succeed(lostReason));
      });
      return Effect.sync(stop);
    });
    const late = Effect.as(
      Effect.sleep(APPROVAL_TIMEOUT_MS),
      m(msg("The server has not confirmed this. Decide again if it is still open.")),
    );
    let reason: string | null = m(msg("The answer could not be sent."));
    return yield* Effect.raceFirst(
      Effect.map(plain, (value) => ({ value })),
      Effect.raceFirst(lost, late),
    ).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        // The request can end a moment before the connection says so.
        if (Cause.hasInterrupts(cause) || shouldRetryThreadOutboxDelivery(error)) {
          return Effect.succeed(lostReason);
        }
        const message = thrownErrorMessage(error, m);
        return Effect.succeed(
          message === null
            ? m(msg("The answer could not be sent."))
            : isOver(message)
              ? m(msg("Not sent: this was already decided or taken back."))
              : message,
        );
      }),
      Effect.flatMap((outcome) => {
        if (typeof outcome === "string") {
          reason = outcome;
          return Effect.interrupt;
        }
        reason = null;
        return Effect.succeed(outcome.value);
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (reason === null) return;
          reopen([requestId]);
          undecided(requestId, reason);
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
