/**
 * Fork: which question cards the user answered on this device, on top of what the server lists, so
 * that a card closes at the press and every list and count agrees. cardAnswers.ts sends them.
 */
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { openSummary } from "@t3tools/shared/questionSnooze";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { ThreadPendingApproval, ThreadPendingUserInput } from "./threadRequests.ts";

export const CardAnswer = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** New with each press, so an answer sent again is no longer the one that was refused. */
  messageId: MessageId,
  commandId: CommandId,
  attempted: Schema.optional(Schema.Boolean),
  requestId: RuntimeRequestId,
  /** Null takes the card down without an answer. */
  answers: Schema.NullOr(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
  /** What only the thread's own message field can add. It goes along when sent again from a card. */
  attachmentsByQuestionId: Schema.optional(UserInputAttachments),
  modelSelection: Schema.optional(ModelSelection),
  /** What the card held, to put back. */
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({
      selectedOptionValues: Schema.optionalKey(Schema.Array(Schema.String)),
      customAnswer: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The question, for when the server no longer lists it. */
  createdAt: Schema.String,
  questions: Schema.Array(OrchestrationV2UserInputQuestion),
  /** The server did not take it, and the user has not dealt with that yet. */
  refusal: Schema.optional(
    Schema.Struct({
      reason: Schema.String,
      /** The question is over, so no card comes back: a notice says what was not sent. */
      over: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type CardAnswer = typeof CardAnswer.Type;
const isCardAnswer = Schema.is(CardAnswer);
const CardAnswerJson = Schema.fromJsonString(CardAnswer);
export const encodeCardAnswer = Schema.encodeSync(CardAnswerJson);
const decodeUnknownAnswer = Schema.decodeUnknownOption(CardAnswerJson);
/** Null for one an older version saved in another form. */
export const decodeCardAnswer = (json: string): CardAnswer | null => {
  const decoded = decodeUnknownAnswer(json);
  return decoded._tag === "Some" && isCardAnswer(decoded.value) ? decoded.value : null;
};

export interface CardAnswerState {
  /** Answered here. They stay in it: a request never opens again, and a row can lag behind. */
  readonly answered: ReadonlySet<string>;
  readonly refused: ReadonlyMap<string, CardAnswer>;
  /** Not delivered within a few seconds, so the user should know. */
  readonly late: ReadonlyArray<CardAnswer>;
  /** Why an approval that was decided here is open again. */
  readonly undecided: ReadonlyMap<string, string>;
}

const NOTHING: CardAnswerState = {
  answered: new Set(),
  refused: new Map(),
  late: [],
  undecided: new Map(),
};
export const cardAnswersAtom = Atom.make(NOTHING).pipe(Atom.keepAlive);
export const lateOf = ({ late }: CardAnswerState) => late;

const senders = new Set<(environmentId: EnvironmentId) => Promise<void>>();
/** The sender's hook. It sits above the connections, which cannot import it to clean up. */
export const onForgetCardAnswers = (forget: (environmentId: EnvironmentId) => Promise<void>) =>
  void senders.add(forget);

/** Drops what waits for a machine that was removed from this device, like its drafts. */
export const forgetCardAnswers = async (environmentId: EnvironmentId): Promise<void> => {
  await Promise.all([...senders].map((forget) => forget(environmentId)));
};

/** Why the last answer to this card did not count. */
export const cardRefusalAtom = Atom.family((requestId: string) =>
  Atom.make(
    (get): string | null => get(cardAnswersAtom).refused.get(requestId)?.refusal?.reason ?? null,
  ),
);

/** Why the last decision on this approval did not count. */
export const approvalReasonAtom = Atom.family((requestId: string) =>
  Atom.make((get): string | null => get(cardAnswersAtom).undecided.get(requestId) ?? null),
);

const shownRows = new WeakMap<
  OrchestrationV2ThreadShell,
  { readonly state: CardAnswerState; readonly row: OrchestrationV2ThreadShell }
>();

function shownRow(
  thread: OrchestrationV2ThreadShell,
  state: CardAnswerState,
): OrchestrationV2ThreadShell {
  const request = thread.pendingRuntimeRequest;
  const known = request === null ? [] : [request, ...(request.open ?? [])];
  // The server leaves the list out when it is long, so there may be more than the one it names.
  const unlisted = request !== null && request.open === undefined;
  if (unlisted || !known.some(({ id }) => state.answered.has(id))) return thread;
  // Lists compare rows by identity, so the same one comes back until something changes.
  const before = shownRows.get(thread);
  if (before?.state === state) return before.row;
  const open = (request?.open ?? []).filter(({ id }) => !state.answered.has(id));
  const row = {
    ...thread,
    pendingRuntimeRequest:
      request !== null && !state.answered.has(request.id)
        ? { ...request, open }
        : openSummary(open),
  };
  shownRows.set(thread, { state, row });
  return row;
}

/** threadLifecycle.ts's hook: thread rows as they are once the answers given here have arrived. */
export function withCardAnswers(
  snapshot: OrchestrationV2ShellSnapshot,
  state: CardAnswerState,
): OrchestrationV2ShellSnapshot {
  if (state.answered.size === 0) return snapshot;
  let changed = false;
  const threads = snapshot.threads.map((thread) => {
    const row = shownRow(thread, state);
    changed ||= row !== thread;
    return row;
  });
  return changed ? { ...snapshot, threads } : snapshot;
}

/**
 * The same for the requests a loaded thread lists. A refused answer always comes back on a card:
 * the composer, where an agent's own question is, does not know the reason.
 */
export function openCardRequests<
  Requests extends {
    readonly approvals: ReadonlyArray<ThreadPendingApproval>;
    readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
    readonly userCards?: ReadonlyArray<ThreadPendingUserInput>;
  },
>(requests: Requests, state: CardAnswerState): Requests {
  const isOpen = ({ requestId }: { readonly requestId: string }) => !state.answered.has(requestId);
  const isRefused = ({ requestId }: ThreadPendingUserInput) => state.refused.has(requestId);
  const { approvals, userInputs, userCards = [] } = requests;
  if ([...approvals, ...userInputs, ...userCards].every(isOpen) && !userInputs.some(isRefused)) {
    return requests;
  }
  return {
    ...requests,
    approvals: approvals.filter(isOpen),
    userInputs: userInputs.filter((request) => isOpen(request) && !isRefused(request)),
    userCards: [...userCards, ...userInputs.filter(isRefused)].filter(isOpen),
  };
}
