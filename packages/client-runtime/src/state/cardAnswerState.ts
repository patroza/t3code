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
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { ThreadPendingApproval, ThreadPendingUserInput } from "./threadRequests.ts";

type OpenRequest = NonNullable<OrchestrationV2PendingRuntimeRequestSummary["open"]>[number];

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
  refusal: Schema.optional(Schema.Struct({ reason: Schema.String })),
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

/** Refused answers of a thread whose question the server no longer has among `listed`. */
const leftOver = (
  { refused }: CardAnswerState,
  thread: ScopedThreadRef,
  listed: ReadonlyArray<{ readonly id: string }>,
): ReadonlyArray<OpenRequest> =>
  refused.size === 0
    ? []
    : [...refused.values()].flatMap((answer) =>
        // Taking down a card that is gone already needs no word about it.
        answer.answers !== null &&
        answer.threadId === thread.threadId &&
        answer.environmentId === thread.environmentId &&
        !listed.some(({ id }) => id === answer.requestId)
          ? [
              {
                id: answer.requestId,
                kind: "user_input" as const,
                createdAt: answer.createdAt,
                // Whatever it was, all the user can do with it now is take it down.
                responseCapability: { type: "message" as const },
                responseMode: "message" as const,
                questions: answer.questions,
              },
            ]
          : [],
      );

const summaryOf = (
  open: ReadonlyArray<OpenRequest>,
): OrchestrationV2PendingRuntimeRequestSummary | null => {
  const [first] = open;
  return first === undefined
    ? null
    : {
        id: first.id,
        kind: first.kind,
        createdAt: DateTime.makeUnsafe(first.createdAt),
        ...(first.responseCapability.type === "message" ? { blocking: false } : {}),
        ...(isUserCardId(first.id) ? { userOnly: true } : {}),
        open,
      };
};

const shownRows = new WeakMap<
  OrchestrationV2ThreadShell,
  { readonly state: CardAnswerState; readonly row: OrchestrationV2ThreadShell }
>();

function shownRow(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
  state: CardAnswerState,
): OrchestrationV2ThreadShell {
  const request = thread.pendingRuntimeRequest;
  const known = request === null ? [] : [request, ...(request.open ?? [])];
  // The server leaves the list out when it is long, so there may be more than the one it names.
  const unlisted = request !== null && request.open === undefined;
  const extra = leftOver(state, { environmentId, threadId: thread.id }, known);
  if (extra.length === 0 && (unlisted || !known.some(({ id }) => state.answered.has(id)))) {
    return thread;
  }
  // Lists compare rows by identity, so the same one comes back until something changes.
  const before = shownRows.get(thread);
  if (before?.state === state) return before.row;
  const open = [...(request?.open ?? []).filter(({ id }) => !state.answered.has(id)), ...extra];
  const row = {
    ...thread,
    pendingRuntimeRequest:
      request !== null && (unlisted || !state.answered.has(request.id))
        ? { ...request, ...(unlisted ? {} : { open }) }
        : summaryOf(open),
  };
  shownRows.set(thread, { state, row });
  return row;
}

/** threadLifecycle.ts's hook: thread rows as they are once the answers given here have arrived. */
export function withCardAnswers(
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ShellSnapshot,
  state: CardAnswerState,
): OrchestrationV2ShellSnapshot {
  if (state.answered.size === 0 && state.refused.size === 0) return snapshot;
  let changed = false;
  const threads = snapshot.threads.map((thread) => {
    const row = shownRow(environmentId, thread, state);
    changed ||= row !== thread;
    return row;
  });
  return changed ? { ...snapshot, threads } : snapshot;
}

/**
 * The same for the requests a loaded thread lists. A refused answer always comes back on a card:
 * the composer, where an agent's own question is, knows neither the reason nor how to end it.
 */
export function openCardRequests<
  Requests extends {
    readonly approvals: ReadonlyArray<ThreadPendingApproval>;
    readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
    readonly userCards?: ReadonlyArray<ThreadPendingUserInput>;
  },
>(
  thread: ScopedThreadRef,
  requests: Requests,
  state: CardAnswerState,
  fromRow: (open: ReadonlyArray<OpenRequest>) => {
    readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
    readonly userCards?: ReadonlyArray<ThreadPendingUserInput>;
  },
): Requests {
  const listed = [...(requests.userCards ?? []), ...requests.userInputs].map(({ requestId }) => ({
    id: requestId,
  }));
  const extra = leftOver(state, thread, listed);
  const approvals = requests.approvals.filter(({ requestId }) => !state.answered.has(requestId));
  const isRefused = ({ requestId }: ThreadPendingUserInput) => state.refused.has(requestId);
  if (
    extra.length === 0 &&
    approvals.length === requests.approvals.length &&
    !listed.some(({ id }) => state.answered.has(id)) &&
    !requests.userInputs.some(isRefused)
  ) {
    return requests;
  }
  const isOpen = ({ requestId }: ThreadPendingUserInput) => !state.answered.has(requestId);
  const back = fromRow(extra);
  return {
    ...requests,
    approvals,
    userInputs: requests.userInputs.filter((request) => isOpen(request) && !isRefused(request)),
    userCards: [
      ...(requests.userCards ?? []).filter(isOpen),
      ...requests.userInputs.filter(isRefused),
      ...back.userInputs,
      ...(back.userCards ?? []),
    ],
  };
}
