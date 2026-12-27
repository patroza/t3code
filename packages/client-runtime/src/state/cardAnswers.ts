/**
 * Fork: sends the answers to question cards. An answer waits on the device until the server has it,
 * also over a restart of either. One the server refuses brings the card back with what the user had
 * picked and typed, even when the question itself is gone by then.
 */
import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { thrownErrorMessage } from "../errors/translatable.ts";
import {
  type CardAnswer,
  type CardAnswerState,
  cardAnswersAtom,
  onForgetCardAnswers,
} from "./cardAnswerState.ts";
import type { EnvironmentShellStatus } from "./environmentShells.ts";
import { createLeadQuickAddOutbox, type SendOutcome } from "./leadQuickAddOutbox.ts";
import { cardDraftsAtom } from "./needsYou.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
} from "./threadOutbox.ts";
import type { ThreadPendingUserInput } from "./threadRequests.ts";

export {
  type CardAnswer,
  cardRefusalAtom,
  decodeCardAnswer,
  encodeCardAnswer,
} from "./cardAnswerState.ts";

/** The server names the request by its id, which tells the user nothing. */
const isOver = (message: string) =>
  /^Runtime request .+ (?:is \w+|was not found)\.$|already been answered/.test(message);

function refusalReason(error: unknown, m: M): string {
  const message = thrownErrorMessage(error, m);
  if (message === null) return m(msg("The answer could not be sent."));
  return isOver(message)
    ? m(msg("Not sent: this question was already answered or taken back."))
    : message;
}

export function createCardAnswers(deps: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly load: () => Promise<ReadonlyArray<CardAnswer>>;
  readonly save: (answers: ReadonlyArray<CardAnswer>) => Promise<void>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  /** Whether this device may answer there, as far as it knows. */
  readonly mayAnswerAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  /** Runs the command that answers, or takes the card down. */
  readonly run: (
    answer: CardAnswer,
    signal: AbortSignal,
  ) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly messages: () => Promise<M>;
  readonly hasThread: (thread: ScopedThreadRef) => boolean;
  /** Shows a refused answer whose thread is gone too, as no card can. */
  readonly stranded: (title: string, text: string) => void;
  readonly randomId: () => string;
}) {
  const { registry } = deps;
  const update = (change: (state: CardAnswerState) => CardAnswerState) =>
    registry.set(cardAnswersAtom, change(registry.get(cardAnswersAtom)));
  const hide = (requestIds: ReadonlyArray<string>) =>
    update(({ answered, refused }) => ({
      answered: new Set([...answered, ...requestIds]),
      refused: new Map([...refused].filter(([id]) => !requestIds.includes(id))),
    }));
  const readyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        resolveThreadOutboxDeliveryAction({
          // The server knows best whether the thread is there, and its refusal says why.
          isCreation: true,
          threadExists: false,
          shellStatus: get(deps.shellStatusAtom(environmentId)),
          environmentConnected: get(deps.connectionPhaseAtom(environmentId)) === "connected",
        }) === "send" && get(deps.mayAnswerAtom(environmentId)),
    ),
  );

  const refuse = (answer: CardAnswer, reason: string) => {
    const { requestId } = answer;
    if (!deps.hasThread(answer)) {
      if (answer.answers === null) return;
      const said = Object.values(answer.answers).flat().join(", ");
      void deps
        .messages()
        .then((m) =>
          deps.stranded(
            m(msg("Answer not sent: its thread was deleted")),
            [answer.questions[0]?.question, said].filter(Boolean).join("\n\n"),
          ),
        );
      return;
    }
    const drafts = cardDraftsAtom(requestId);
    if (Object.keys(registry.get(drafts)).length === 0) registry.set(drafts, answer.drafts);
    update(({ answered, refused }) => ({
      answered: new Set([...answered].filter((id) => id !== requestId)),
      refused: new Map(refused).set(requestId, { answer, reason }),
    }));
  };

  const outbox = createLeadQuickAddOutbox<CardAnswer>({
    registry,
    load: async () => {
      const saved = await deps.load().catch(() => []);
      hide(saved.map(({ requestId }) => requestId));
      return saved;
    },
    // Without storage the answer still goes out while the app is open.
    save: (answers) => deps.save(answers).catch(() => undefined),
    readyAtom,
    send: async (answer, signal): Promise<SendOutcome> => {
      const result = await deps.run(answer, signal);
      if (result._tag !== "Failure") return { _tag: "Sent" };
      const error = Cause.squash(result.cause);
      return Cause.hasInterrupts(result.cause) || shouldRetryThreadOutboxDelivery(error)
        ? { _tag: "Retry" }
        : { _tag: "Refused", reason: refusalReason(error, await deps.messages()) };
    },
    refused: refuse,
    discard: () => undefined,
  });

  onForgetCardAnswers(outbox.forget);
  return {
    /** Sends what still waited when the app was closed. */
    start: () => void outbox.start(),
    /** Closes the card at once. A second press finds it closed and sends nothing. */
    answer: (
      thread: ScopedThreadRef,
      request: ThreadPendingUserInput,
      answers: CardAnswer["answers"],
      drafts: Readonly<Record<string, PendingUserInputDraftAnswer>>,
    ): void => {
      const { requestId } = request;
      const state = registry.get(cardAnswersAtom);
      if (state.answered.has(requestId)) return;
      hide([requestId]);
      const id = deps.randomId();
      void outbox.add({
        environmentId: thread.environmentId,
        threadId: thread.threadId,
        messageId: MessageId.make(id),
        commandId: CommandId.make(id),
        requestId,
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
        createdAt: request.createdAt,
        questions: request.questions as CardAnswer["questions"],
      });
    },
  };
}
