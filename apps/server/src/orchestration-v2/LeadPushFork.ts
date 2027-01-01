/**
 * Fork: notifies the user when something under a lead waits for them, and takes it back when it no
 * longer does. A phone is reached through Expo's push service, which holds the app's Apple key.
 */
import type { ClientActivityLease } from "@t3tools/contracts/background";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  type EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  LEAD_THREAD_WS_METHODS,
  type LeadNotifyEvent,
  type LeadNotifyReply,
  LeadPushError,
  type LeadPushProblem,
  type LeadPushSetInput,
} from "@t3tools/contracts/leadThreadRpc";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import { isLeadThread, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { watchContextMessagesBeforeQuestion } from "@t3tools/shared/leadView";
import { dueSince, withoutSnoozed } from "@t3tools/shared/questionSnooze";
import { questionPreview } from "@t3tools/shared/userCards";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { PhoneUse } from "../background/phoneUseFork.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import {
  answerCategory,
  answerCommand,
  decodeLeadAnswer,
  decodeWatchRequest,
  sealWatchMessages,
  sealWatchQuestion,
  watchAnswersCommand,
  watchReference,
  isSignedWith,
  type LeadAnswer,
  type LeadAnswerOutcome,
  outcomeProof,
  type PhoneQuestion,
  phoneQuestion,
  type WatchAnswersMap,
} from "./LeadAnswerFork.ts";
import { isLinkedLead } from "./LeadFamilyFork.ts";
import * as LeadNotifyDevices from "./LeadNotifyDevicesFork.ts";
import { mayAskUser, mayEndAsk } from "./LeadThreadReturnFork.ts";
import { flagIs, leadThreadsOn } from "./LeadThreadTurnFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeSnoozeClock } from "./QuestionSnoozeFork.ts";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push";
/** Holds the phones' addresses, so it lives with the secrets and not in the database. */
const STATE_SECRET = "fork-lead-push";
const NEEDS_YOU_PATH = "/needs-you";

/** A question answered within this time notifies nobody, and later ones join the first. */
const QUIET_MS = 8_000;
const LONGEST_WAIT_MS = 30_000;
/** Without input for this long, the user is no longer at that computer. */
const IDLE_MS = 3 * 60_000;
/**
 * Another device was used since, and for this long nobody came back here: the user went over there.
 * A glance is shorter.
 */
const WENT_OVER_MS = 15_000;
/** A closed app, a sleeping laptop or a lost connection may be back within this time. */
const GONE_MS = 60_000;
/** How often the computer that shows a notification is asked whether the user is still there. */
const CHECK_EVERY = "15 seconds";
/** A phone app on screen says so only every 75 seconds, so it counts as used this recently. */
const PHONE_USED_MS = 30_000;
const MAX_SENT_KEYS = 500;
const MAX_ON_PHONES = 200;
const MAX_ASKED = 200;
/** Answers refused before. Each press of the same one asks the engine anew. */
const MAX_ANSWER_TRIES = 50;
/** What ends together is taken off the phone in one go, because Apple limits silent messages. */
const CLEAR_AFTER_MS = 2_000;
/** A silent message may overtake the notification it is about, so it does not leave sooner. */
const ARRIVES_WITHIN_MS = 10_000;
const CLEAR_FOR_SECONDS = 24 * 60 * 60;
/** Each costs 39 of the 4,096 bytes Apple allows, beside the question. */
const MAX_HANDLED = 10;
/** Of those 4,096 bytes, what is left once Expo has added its own. */
const MAX_MESSAGE_BYTES = 3_700;
const MAX_QUESTION_LENGTH = 160;

const isFlagOn = (env: NodeJS.ProcessEnv): boolean =>
  flagIs(env, "lead_push", "true|1|yes|on") ||
  /(?:^|,)\s*lead_push\s*(?:,|$)/i.test(env.T3CODE_FEATURE_FLAGS ?? "");

export const leadPushEnabled = Effect.map(
  HostProcess.Environment,
  (env) => leadThreadsOn() && isFlagOn(env),
);

const WatchReference = Schema.Struct({
  ref: Schema.String,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
});
const PushState = Schema.Struct({
  phones: Schema.Array(
    Schema.Struct({
      token: Schema.String,
      sessionId: Schema.String,
      includeQuestion: Schema.Boolean,
      /** Only for a build that can answer from the notification. */
      answers: Schema.optional(Schema.Struct({ phoneId: Schema.String, key: Schema.String })),
      /** What this phone got buttons for. Its key answers nothing else. */
      watch: Schema.optional(Schema.Array(WatchReference)),
      asked: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  /** What was notified already, so a restart does not send it again. */
  sent: Schema.Array(Schema.String),
  /** Not on the phone yet: still to be shown, or shown on a computer and not answered. */
  waiting: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        keys: Schema.Array(Schema.String),
        shown: Schema.NullOr(
          Schema.Struct({
            id: Schema.String,
            deviceId: Schema.String,
            leads: Schema.optional(Schema.Number),
            /** When it moved, or could not, because the user was at another computer. */
            handedOnAt: Schema.optional(Schema.Number),
          }),
        ),
        /** The push service refused it, so it is for the computers. */
        noPhone: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  /** On the phones, until it is over and taken off them. */
  onPhones: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        at: Schema.Number,
        /** How many leads the notification speaks of. */
        leads: Schema.Number,
        threadId: ThreadId,
        keys: Schema.Array(Schema.String),
      }),
    ),
  ),
  /** Taken off the phones, as far as Apple delivered that. The next notification says it again. */
  handled: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, at: Schema.Number }))),
});
type PushState = typeof PushState.Type;
const PushStateJson = Schema.fromJsonString(PushState);
const decodeState = Schema.decodeUnknownOption(PushStateJson);
const encodeState = Schema.encodeEffect(PushStateJson);
const NO_STATE: PushState = { phones: [], sent: [] };

const ExpoTicket = Schema.Struct({
  status: Schema.String,
  id: Schema.optional(Schema.String),
  details: Schema.optional(Schema.Struct({ error: Schema.optional(Schema.String) })),
});
type ExpoTicket = typeof ExpoTicket.Type;
const decodeTickets = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.Array(ExpoTicket) }));
const decodeReceipts = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.Record(Schema.String, ExpoTicket) }),
);

class ExpoRefused extends Schema.TaggedError<ExpoRefused>()("ExpoRefused", {
  status: Schema.Number,
}) {}

/** Something on this server failed before anything was sent. */
class NotPrepared extends Schema.TaggedError<NotPrepared>()("NotPrepared", {
  cause: Schema.Defect(),
}) {}
const notPrepared = (cause: unknown) => new NotPrepared({ cause });

const isExpoRefused = Schema.is(ExpoRefused);
const isRefusedNow = Schema.is(Orchestrator.OrchestratorDispatchError);
const isRefusedBefore = Schema.is(Orchestrator.OrchestratorCommandPreviouslyRejectedError);

interface PushMessage {
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  readonly path: string;
  /** Names it on the phone. One with the same id takes the place of an earlier one. */
  readonly id?: string;
  /** No sound and no banner: it only corrects one the user has seen. */
  readonly quiet?: boolean;
  /** Notifications that are over. It wakes the app, which takes them off. */
  readonly handled?: ReadonlyArray<string>;
  /** What its buttons answer. */
  readonly watch?: typeof WatchReference.Type;
  readonly answerable?:
    | {
        readonly category: string;
        readonly threadId: string;
        readonly requestId: string;
      }
    | undefined;
}

/** What waits on the worker. */
type Wake =
  | { readonly type: "asked"; readonly threadId: ThreadId }
  | { readonly type: "check" }
  /** It reached no phone. When refused, the phones are still there, but not for this one. */
  | { readonly type: "undelivered"; readonly id: string; readonly isRefused: boolean }
  | {
      readonly type: "connected";
      readonly deviceId: string;
      readonly showing: ReadonlyArray<string>;
      readonly closeHere: (id: string) => Effect.Effect<unknown>;
    };

const byId = <Entry extends { readonly id: string }>(entries: ReadonlyArray<Entry>) =>
  Map.groupBy(entries, ({ id }) => id);

interface WaitingAsk {
  readonly threadId: ThreadId;
  readonly keys: ReadonlyArray<string>;
  /** Each question by its key. An approval has none. */
  readonly questions: ReadonlyMap<string, { readonly line: string; readonly phone: PhoneQuestion }>;
  readonly lead: WaitingLead;
  /** Itself and every thread up to the lead: a change to one of them may end this. */
  readonly chain: ReadonlyArray<string>;
}

const leadsOf = (asks: ReadonlyArray<WaitingAsk>): number =>
  new Set(asks.map(({ lead }) => lead.id)).size;

interface WaitingLead {
  /** Its own id, or the tag naming it when only another machine knows the lead. */
  readonly id: string;
  readonly title: string | null;
  readonly path: string;
  /** Set when it is on another machine. */
  readonly environmentId?: EnvironmentId;
}

/** When a phone was last used. One still on screen says so too rarely to go by its last word. */
const phoneUsedAt = (
  clients: ReadonlyArray<ClientActivityLease>,
  lastAt: number,
  now: number,
): number =>
  Math.max(
    lastAt,
    ...clients
      .filter(
        (client) =>
          client.clientKind === "mobile" &&
          client.visible &&
          client.focused &&
          DateTime.toEpochMillis(client.expiresAt) > now,
      )
      .map(({ updatedAt }) => Math.max(DateTime.toEpochMillis(updatedAt), now - PHONE_USED_MS)),
  );

/**
 * The one place that decides where a notification goes: to the computers it returns, in that order,
 * and to the phone when none of them can show it. "later" while computers may still reconnect.
 */
function whereTo(input: {
  readonly devices: ReadonlyArray<LeadNotifyDevices.AnsweringDevice>;
  readonly hasPhone: boolean;
  readonly phoneUsedAt: number;
  readonly now: number;
  readonly startedAt: number;
}): ReadonlyArray<LeadNotifyDevices.AnsweringDevice> | "later" {
  const { devices, hasPhone, now } = input;
  const inUse = devices.filter(({ idleMs }) => idleMs <= IDLE_MS);
  if (
    inUse.length === 0 &&
    now - input.startedAt < GONE_MS &&
    input.phoneUsedAt === Number.NEGATIVE_INFINITY
  ) {
    return "later";
  }
  // Without a phone, a computer nobody uses is better than nothing.
  return hasPhone ? inUse.filter(({ idleMs }) => now - idleMs >= input.phoneUsedAt) : devices;
}

/** The computers to try, in that order, and whether the phone gets it when none shows it. */
interface Move {
  readonly targets: ReadonlyArray<LeadNotifyDevices.AnsweringDevice>;
  readonly toPhone: boolean;
}

/**
 * Where to move what a computer shows, because the user was at another device since. Null when it
 * stays. Between computers that happens once, and again only when the one that shows it was left
 * for good: somebody who works at two side by side would get it anew with each change.
 */
function usedSince(input: {
  readonly shown: { readonly deviceId: string; readonly handedOnAt?: number | undefined };
  readonly answering: ReadonlyArray<LeadNotifyDevices.AnsweringDevice>;
  readonly isGone: boolean;
  readonly hasPhone: boolean;
  readonly phoneOpenedAt: number;
  readonly now: number;
}): Move | null {
  const { shown, answering, hasPhone, phoneOpenedAt, now } = input;
  const here = answering.find(({ deviceId }) => deviceId === shown.deviceId);
  // One that vanished may be back. With a phone, that decides once it is gone.
  if (here === undefined ? hasPhone || !input.isGone : here.idleMs < WENT_OVER_MS) return null;
  const idleHere = here?.idleMs ?? Number.POSITIVE_INFINITY;
  const toPhone = hasPhone && phoneOpenedAt > now - idleHere;
  const targets = answering.filter(
    ({ deviceId, idleMs }) =>
      deviceId !== shown.deviceId &&
      idleMs <= IDLE_MS &&
      idleMs < idleHere &&
      (!toPhone || now - idleMs >= phoneOpenedAt),
  );
  if (targets.length === 0) return toPhone ? { targets, toPhone } : null;
  const isAgain =
    shown.handedOnAt !== undefined && (idleHere <= IDLE_MS || now - shown.handedOnAt < IDLE_MS);
  return isAgain ? null : { targets, toPhone };
}

/** The one thing it is about. Several have no room, and get the wording for no text. */
function onlyAsk(asks: ReadonlyArray<WaitingAsk>) {
  const [ask, ...others] = asks;
  const [key, ...otherKeys] = ask?.keys ?? [];
  if (ask === undefined || key === undefined || others.length > 0 || otherKeys.length > 0) {
    return null;
  }
  return {
    question: ask.questions.get(key) ?? null,
    threadId: ask.threadId,
    requestId: isActionKey(ask.threadId, key) ? null : RuntimeRequestId.make(requestOfKey(key)),
  };
}

/** Expo, Apple and the lock screen see this: the lead's name, and the question if the user wants. */
function pushMessage(
  asks: ReadonlyArray<WaitingAsk>,
  { includeQuestion, answers }: PushState["phones"][number],
): PushMessage {
  const [first] = asks;
  const leads = leadsOf(asks);
  if (first === undefined || leads > 1) {
    return { title: "T3 Code", body: `${leads} leads need you`, path: NEEDS_YOU_PATH };
  }
  const { title, path } = first.lead;
  const ask = includeQuestion ? onlyAsk(asks) : null;
  const question = ask?.question?.phone;
  return {
    title: title ?? "T3 Code",
    ...(question?.subtitle === undefined ? {} : { subtitle: question.subtitle }),
    body: question?.text ?? (title === null ? "A lead needs you" : "Needs you"),
    path,
    ...(answers && question?.watchable && ask?.requestId
      ? {
          watch: {
            ref: watchReference(ask.threadId, ask.requestId),
            threadId: ask.threadId,
            requestId: ask.requestId,
          },
        }
      : {}),
    ...(answers === undefined || question?.choices == null || ask?.requestId == null
      ? {}
      : {
          answerable: {
            category: answerCategory(question.choices),
            threadId: ask.threadId,
            requestId: ask.requestId,
          },
        }),
  };
}

const threadPath = (environmentId: string, threadId: string) =>
  `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;

/**
 * The same for a computer, which words it in its own language. It comes over the app's own
 * connection and passes no outside server, so the question is always in it.
 */
function shownLead(
  environmentId: EnvironmentId,
  asks: ReadonlyArray<WaitingAsk>,
): LeadNotifyDevices.ShownLead {
  const leads = new Map(asks.map(({ lead }) => [lead.id, lead]));
  const [only] = leads.values();
  const ask = onlyAsk(asks);
  return {
    leadCount: leads.size,
    question: ask?.question?.line ?? null,
    asked: ask === null ? null : { threadId: ask.threadId, requestId: ask.requestId },
    lead:
      only === undefined || leads.size > 1 || only.path === NEEDS_YOU_PATH
        ? null
        : {
            environmentId: only.environmentId ?? environmentId,
            threadId: ThreadId.make(only.id),
            title: only.title,
          },
  };
}

/** A wait without a card, such as a sign-in, has no request to name it. */
const actionKey = (threadId: ThreadId, since = "") => `${threadId}:action:${since}`;
const isActionKey = (threadId: ThreadId, key: string) => key.startsWith(actionKey(threadId));

/** One that was put away and is due again is news once more, so it gets a key of its own. */
const requestKey = (thread: OrchestrationV2ThreadShell, requestId: string, now: number) => {
  const since = dueSince(thread, requestId, now);
  return since === null ? requestId : `${requestId}@snoozed:${since}`;
};
/** The user heard of it on the machine this thread moved from, unless it is due again since. */
const toldBeforeMove = (thread: OrchestrationV2ThreadShell, key: string): boolean => {
  if (thread.movedFrom === undefined) return false;
  const due = /@snoozed:(\d+)$/.exec(key)?.[1];
  if (due !== undefined) return Number(due) < DateTime.toEpochMillis(thread.createdAt);
  const request = thread.pendingRuntimeRequest;
  const asked = [...(request === null ? [] : [request]), ...(request?.open ?? [])].find(
    ({ id }) => id === key,
  );
  if (asked === undefined) return false;
  const at = DateTime.make(asked.createdAt);
  return Option.isSome(at) && DateTime.isLessThan(at.value, thread.createdAt);
};
const requestOfKey = (key: string) => key.replace(/@snoozed:\d+$/, "");

const askKeys = (thread: OrchestrationV2ThreadShell, now: number): ReadonlyArray<string> => {
  const request = thread.pendingRuntimeRequest;
  if (leadAskKind(thread) !== "action" && request !== null) {
    const open = (request.open ?? []).filter(({ kind }) => kind !== "auth_refresh");
    return (open.length === 0 ? [request] : open).map(({ id }) => requestKey(thread, id, now));
  }
  const since = (thread.pendingBackgroundTasks ?? []).find(
    ({ needsUserAction }) => needsUserAction === true,
  )?.needsUserActionAt;
  return [actionKey(thread.id, since)];
};

const shortened = (text: string): string => {
  if (text.length <= MAX_QUESTION_LENGTH) return text;
  const cut = text.slice(0, MAX_QUESTION_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  // One long word, or a language without spaces, is cut where the room ends.
  const end = lastSpace > MAX_QUESTION_LENGTH / 2 ? lastSpace : MAX_QUESTION_LENGTH - 1;
  return `${cut
    .slice(0, end)
    .toWellFormed()
    .replace(/[\s,;:.\uFFFD]+$/, "")}…`;
};

const questionsOf = (thread: OrchestrationV2ThreadShell, now: number): WaitingAsk["questions"] =>
  new Map(
    (thread.pendingRuntimeRequest?.open ?? []).flatMap(({ id, questions = [] }) => {
      const text = questionPreview(questions[0]?.question ?? "");
      if (text === "") return [];
      const line = shortened(text);
      const phone = phoneQuestion(thread.id, id, questions, line);
      return [[requestKey(thread, id, now), { line, phone }] as const];
    }),
  );

const problemOf = (ticket: ExpoTicket): LeadPushProblem | null => {
  if (ticket.status === "ok") return null;
  switch (ticket.details?.error) {
    case "InvalidCredentials":
      return "apple-key";
    case "DeviceNotRegistered":
      return "unregistered";
    default:
      return "refused";
  }
};

export class LeadPush extends Context.Service<
  LeadPush,
  {
    readonly set: (
      sessionId: string,
      input: LeadPushSetInput,
    ) => Effect.Effect<Pick<PushState["phones"][number], "answers">, LeadPushError>;
    /** Sends one test and waits for what Apple said, as far as Expo knows it by then. */
    readonly test: (token: string) => Effect.Effect<LeadPushProblem | null, LeadPushError>;
    /** An answer given on a notification. Null when no phone with this key may give one. */
    readonly answer: <E, R>(
      signed: { readonly phoneId: string; readonly signature: string; readonly body: string },
      dispatch: (
        sessionId: AuthSessionId,
        command: OrchestrationV2Command,
      ) => Effect.Effect<unknown, E, R>,
    ) => Effect.Effect<
      {
        readonly outcome: LeadAnswerOutcome | "question" | "messages";
        readonly sealed?: string;
        readonly proof: string;
      } | null,
      | E
      | ProjectionStore.ProjectionStoreV2Error
      | ServerSecretStore.SecretStoreError
      | SqlError.SqlError,
      R
    >;
    /** Which of these notifications have nothing left that waits. */
    readonly over: (ids: ReadonlyArray<string>) => Effect.Effect<Array<string>, LeadPushError>;
    /** Null when this server does not notify. */
    readonly devices: {
      readonly connect: (
        deviceId: string,
        /** What the app still shows. Older apps do not say. */
        showing?: ReadonlyArray<string>,
      ) => Stream.Stream<LeadNotifyEvent>;
      readonly reply: (reply: LeadNotifyReply) => Effect.Effect<unknown>;
    } | null;
  }
>()("t3/orchestration-v2/LeadPushFork/LeadPush") {}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const background = yield* BackgroundPolicy.BackgroundPolicy;
  const phoneUse = yield* PhoneUse;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const http = yield* HttpClient.HttpClient;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const enabled = yield* leadPushEnabled;
  const devices = yield* LeadNotifyDevices.make;
  const random = yield* SecureRandom.SecureRandom;
  const oneAtATime = Semaphore.makeUnsafe(1);

  const readState = secrets
    .get(STATE_SECRET)
    .pipe(
      Effect.map((stored) =>
        Option.flatMap(stored, (bytes) => decodeState(new TextDecoder().decode(bytes))).pipe(
          Option.getOrElse(() => NO_STATE),
        ),
      ),
    );
  const updateState = Effect.fnUntraced(function* (change: (state: PushState) => PushState) {
    const before = yield* readState;
    const after = change(before);
    if (after === before) return;
    yield* secrets.set(STATE_SECRET, new TextEncoder().encode(yield* encodeState(after)));
  }, oneAtATime.withPermits(1));

  const withSent = (state: PushState, keys: ReadonlyArray<string>): PushState => ({
    ...state,
    sent: [...new Set([...state.sent, ...keys])].slice(-MAX_SENT_KEYS),
  });
  const forget = (tokens: ReadonlyArray<string>) =>
    updateState((state) =>
      state.phones.some(({ token }) => tokens.includes(token))
        ? { ...state, phones: state.phones.filter(({ token }) => !tokens.includes(token)) }
        : state,
    );

  /** The nearest lead at or above a thread, which is where its question shows. */
  const leadOf = Effect.fnUntraced(function* (
    asking: OrchestrationV2ThreadShell,
    seen: Set<string>,
    /** Told already. After a restart the lead's own server has yet to say again that it is one. */
    told: boolean,
  ) {
    let thread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "title" | "tags" | "lineage" | "delegatedFrom" | "archivedAt" | "deletedAt"
    > = asking;
    while (!seen.has(thread.id)) {
      seen.add(thread.id);
      if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
      if (isLeadThread(thread)) {
        return { id: thread.id, title: thread.title, path: threadPath(environmentId, thread.id) };
      }
      const { relationshipToParent, parentThreadId } = thread.lineage;
      const tag = ledByTagOf(thread);
      const from = thread.delegatedFrom;
      if (tag !== null) {
        const lead = yield* projections.findThread(ThreadId.make(tag.slice(ledByTag("").length)));
        // The tag names a lead, also one that only another machine has.
        if (lead === null) return { id: tag, title: null, path: NEEDS_YOU_PATH };
        thread = lead;
      } else if (relationshipToParent === "subagent" && parentThreadId !== null) {
        const parent = yield* projections.findThread(parentThreadId);
        if (parent === null) return null;
        thread = parent;
      } else if (from != null && (told || isLinkedLead(from))) {
        const path = threadPath(from.environmentId, from.threadId);
        return {
          id: from.threadId,
          title: from.title ?? null,
          path,
          environmentId: from.environmentId,
        };
      } else return null;
    }
    return null;
  });

  const waitingAsk = Effect.fnUntraced(function* (
    row: OrchestrationV2ThreadShell | null,
    told = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const thread = row && withoutSnoozed(row, now);
    if (thread === null || leadAskKind(thread) === null) return null;
    // It is asked where the thread went on.
    if (thread.handoff?.state === "departed") return null;
    const chain = new Set<string>();
    const lead: WaitingLead | null = yield* leadOf(thread, chain, told);
    if (lead === null) return null;
    const keys = askKeys(thread, now).filter((key) => !toldBeforeMove(thread, key));
    if (keys.length === 0) return null;
    return {
      threadId: thread.id,
      keys,
      questions: questionsOf(thread, now),
      lead,
      chain: [...chain],
    } satisfies WaitingAsk;
  });

  /** What of an announced thing still waits. Null once all of it is over. */
  const stillWaiting = Effect.fnUntraced(function* <
    Entry extends { readonly threadId: ThreadId; readonly keys: ReadonlyArray<string> },
  >(entry: Entry) {
    const ask = yield* waitingAsk(yield* projections.getThreadShell(entry.threadId), true);
    const keys = ask?.keys.filter((key) => entry.keys.includes(key)) ?? [];
    return ask === null || keys.length === 0
      ? null
      : { entry: { ...entry, keys }, ask: { ...ask, keys } };
  });
  const allStillWaiting = <Entry extends Parameters<typeof stillWaiting>[0]>(
    entries: ReadonlyArray<Entry>,
  ) =>
    Effect.forEach(entries, (entry) => stillWaiting(entry)).pipe(
      Effect.map((all) => all.filter((one) => one !== null)),
    );
  /** What still waits of a notification on the phones. */
  const openOnPhones = Effect.fnUntraced(function* (id: string) {
    const { onPhones = [] } = yield* readState;
    return yield* allStillWaiting(onPhones.filter((entry) => entry.id === id));
  });
  const isOver = (id: string) => Effect.map(openOnPhones(id), (open) => open.length === 0);

  const allAsking = Effect.gen(function* () {
    const { threads } = yield* projections.getShellSnapshot({ location: "active" });
    const now = yield* Clock.currentTimeMillis;
    return threads
      .map((thread) => withoutSnoozed(thread, now))
      .filter((thread) => leadAskKind(thread) !== null);
  });

  const post = Effect.fnUntraced(function* (path: "send" | "getReceipts", body: unknown) {
    const response = yield* HttpClientRequest.post(`${EXPO_PUSH_URL}/${path}`).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
    );
    if (response.status !== 200) return yield* new ExpoRefused({ status: response.status });
    return yield* response.json;
  }, Effect.timeout("15 seconds"));

  const postMessages = (messages: ReadonlyArray<object>) =>
    post("send", messages).pipe(
      Effect.flatMap(decodeTickets),
      Effect.map(({ data }) => data),
    );
  const send = (
    messages: ReadonlyArray<{ readonly token: string; readonly message: PushMessage }>,
  ) =>
    postMessages(
      messages.map(({ token, message }) => {
        const whole = expoMessage(token, message);
        const isTooLarge = Buffer.byteLength(JSON.stringify(whole)) > MAX_MESSAGE_BYTES;
        return isTooLarge ? expoMessage(token, { ...message, handled: [] }) : whole;
      }),
    );
  const expoMessage = (
    token: string,
    { title, subtitle, body, path, id, quiet, handled = [], answerable, watch }: PushMessage,
  ) => ({
    to: token,
    title,
    ...(subtitle === undefined ? {} : { subtitle }),
    body,
    ...(quiet ? { interruptionLevel: "passive" } : { sound: "default" }),
    priority: "high",
    ...(id === undefined ? {} : { collapseId: id }),
    ...(answerable === undefined ? {} : { categoryId: answerable.category }),
    ...(handled.length === 0 ? {} : { contentAvailable: true }),
    data: {
      deepLink: path,
      ...(handled.length === 0 ? {} : { leadHandled: handled }),
      ...(watch ? { leadWatch: watch.ref } : {}),
      ...(id === undefined ? {} : { leadNotify: { id, environmentId } }),
      ...(answerable === undefined
        ? {}
        : {
            leadAnswer: {
              threadId: answerable.threadId,
              requestId: answerable.requestId,
            },
          }),
    },
  });

  const receiptsOf = (tickets: ReadonlyArray<ExpoTicket>) => {
    const ids = tickets.flatMap(({ id }) => (id === undefined ? [] : [id]));
    return ids.length === 0
      ? Effect.succeed<Readonly<Record<string, ExpoTicket>>>({})
      : post("getReceipts", { ids }).pipe(
          Effect.flatMap(decodeReceipts),
          Effect.map(({ data }) => data),
        );
  };

  const retrying = <A, E extends { readonly _tag: string }, R>(sending: Effect.Effect<A, E, R>) =>
    sending.pipe(
      Effect.retry({
        schedule: Schedule.exponential("2 seconds"),
        times: 5,
        // Not after a timeout, because Expo may have taken that one.
        while: (error) =>
          error._tag === "HttpClientError" ||
          error._tag === "NotPrepared" ||
          (isExpoRefused(error) && (error.status === 429 || error.status >= 500)),
      }),
    );

  const queue = yield* Queue.unbounded<Wake>();
  let checkQueued = false;
  const queueCheck = Effect.suspend(() => {
    if (checkQueued) return Effect.void;
    checkQueued = true;
    return Queue.offer(queue, { type: "check" });
  });

  /** On their way to the phones. Only once they left can they be taken off again. */
  const leaving = new Set<string>();
  const dropFromPhones = (ids: ReadonlyArray<string>) =>
    updateState((state) => ({
      ...state,
      onPhones: (state.onPhones ?? []).filter(({ id }) => !ids.includes(id)),
    }));

  /** Expo's answer comes in two parts: whether it took the message, and later what Apple said. */
  const deliver = Effect.fn("LeadPush.deliver")(
    function* (id: string, phones: PushState["phones"], isCorrection: boolean) {
      const tickets = yield* Effect.gen(function* () {
        // Some or all may have been answered since, above all while Expo could not be reached.
        const messages = yield* openOnPhones(id).pipe(
          Effect.flatMap((open) =>
            open.length === 0
              ? Effect.succeed(null)
              : messagesFor(
                  phones,
                  open.map(({ ask }) => ask),
                  { id, ...(isCorrection ? { quiet: true } : {}) },
                ),
          ),
          Effect.mapError(notPrepared),
        );
        return messages === null ? null : yield* send(messages);
      }).pipe(
        retrying,
        Effect.ensuring(Effect.sync(() => leaving.delete(id))),
        // After a timeout Expo may have taken it, and a correction leaves the first one there.
        Effect.tapError((error) =>
          !isCorrection &&
          (error._tag === "HttpClientError" ||
            error._tag === "ExpoRefused" ||
            error._tag === "NotPrepared")
            ? Queue.offer(queue, {
                type: "undelivered",
                id,
                isRefused: error._tag !== "NotPrepared",
              })
            : Effect.void,
        ),
      );
      if (tickets === null) {
        // A correction is about one that is on the phone, so that has to go.
        return yield* isCorrection ? queueCheck : dropFromPhones([id]);
      }
      yield* queueCheck;
      yield* Effect.sleep("30 seconds");
      const receipts = yield* receiptsOf(tickets);
      const gone: Array<string> = [];
      let refused = 0;
      for (const [index, ticket] of tickets.entries()) {
        const problem = problemOf(
          ticket.id === undefined ? ticket : (receipts[ticket.id] ?? ticket),
        );
        if (problem === null) continue;
        const token = phones[index]?.token;
        if (problem === "unregistered" && token !== undefined) gone.push(token);
        else {
          refused += 1;
          yield* Effect.logWarning("a phone notification was not delivered", { problem });
        }
      }
      if (gone.length > 0) yield* forget(gone);
      if (gone.length + refused < phones.length || (isCorrection && refused > 0)) return;
      yield* Queue.offer(queue, { type: "undelivered", id, isRefused: refused > 0 });
    },
    // Only the kind of failure: the request in the cause holds the phone's address.
    Effect.catch((error) =>
      Effect.logWarning("sending a phone notification failed", { reason: error._tag }),
    ),
  );

  const sessionsOf = (sessionIds: ReadonlyArray<string>) =>
    sql<{
      readonly id: string;
      readonly expires_at: string;
      readonly revoked_at: string | null;
      readonly scopes: string;
    }>`
      SELECT session_id AS id, expires_at, revoked_at, scopes FROM auth_sessions
      WHERE ${sql.in("session_id", sessionIds)}
    `;
  /**
   * An expired session takes no answers either. One of T3 Connect ends within the hour on purpose:
   * nobody tells this server when that account is closed or changed.
   */
  const mayAnswer = (
    session: Effect.Success<ReturnType<typeof sessionsOf>>[number] | undefined,
    now: number,
  ) =>
    session !== undefined &&
    session.revoked_at === null &&
    Date.parse(session.expires_at) > now &&
    session.scopes.includes(`"${AuthOrchestrationOperateScope}"`);

  /** Reading a thread's context messages requires the same read scope the signed-in phone needs. */
  const mayReadContext = (
    session: Effect.Success<ReturnType<typeof sessionsOf>>[number] | undefined,
  ) => session !== undefined && session.scopes.includes(`"${AuthOrchestrationReadScope}"`);

  const loadWatchContext = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    askedAt: number | null,
  ) {
    const records = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"]);
    return watchContextMessagesBeforeQuestion({
      isLead: isLeadThread(records.thread),
      leadSince:
        records.thread.leadSince == null ? null : DateTime.toEpochMillis(records.thread.leadSince),
      requestId,
      askedAt,
      turnItems: records.turnItems,
      messages: records.messages,
    });
  });

  /** A phone whose access was taken away gets nothing more, and one that expired no buttons. */
  const allowedPhones = Effect.fnUntraced(function* ({ phones }: PushState) {
    if (phones.length === 0) return phones;
    const sessions = new Map(
      (yield* sessionsOf(phones.map(({ sessionId }) => sessionId))).map((one) => [one.id, one]),
    );
    const isRevoked = ({ sessionId }: (typeof phones)[number]) =>
      (sessions.get(sessionId)?.revoked_at ?? null) !== null;
    const revoked = phones.filter(isRevoked);
    if (revoked.length > 0) yield* forget(revoked.map(({ token }) => token));
    const now = yield* Clock.currentTimeMillis;
    return phones
      .filter((phone) => !isRevoked(phone))
      .map((phone) =>
        mayAnswer(sessions.get(phone.sessionId), now) ? phone : { ...phone, answers: undefined },
      );
  });

  /** The messages for the phones, once it is noted what each of them may answer. */
  const messagesFor = Effect.fnUntraced(function* (
    phones: PushState["phones"],
    asks: ReadonlyArray<WaitingAsk>,
    over: Pick<PushMessage, "id" | "quiet">,
  ) {
    const since = (yield* Clock.currentTimeMillis) - CLEAR_FOR_SECONDS * 1_000;
    const handled = ((yield* readState).handled ?? [])
      .filter(({ at }) => at > since)
      .map(({ id }) => id);
    const messages = phones.map((phone) => ({
      token: phone.token,
      message: { ...pushMessage(asks, phone), ...over, handled },
    }));
    const asked = new Map(
      messages.flatMap(({ token, message }) =>
        message.watch === undefined && message.answerable === undefined ? [] : [[token, message]],
      ),
    );
    if (asked.size > 0) {
      yield* updateState((state) => ({
        ...state,
        phones: state.phones.map((phone) => {
          const message = asked.get(phone.token);
          const watch = message?.watch;
          const requestId = message?.answerable?.requestId;
          if (
            (!watch && requestId === undefined) ||
            !phone.includeQuestion ||
            phone.answers?.phoneId !== phones.find((p) => p.token === phone.token)?.answers?.phoneId
          ) {
            return phone;
          }
          return {
            ...phone,
            watch:
              watch === undefined
                ? phone.watch
                : [...(phone.watch ?? []).filter((w) => w.ref !== watch.ref), watch].slice(
                    -MAX_ASKED,
                  ),
            asked:
              requestId === undefined
                ? phone.asked
                : [...new Set([...(phone.asked ?? []), requestId])].slice(-MAX_ASKED),
          };
        }),
      }));
    }
    return messages;
  });

  const clearing = new Set<string>();
  /** A message without any text, only for the app. It goes to every phone, as the notification did. */
  const clearOnPhones = Effect.fn("LeadPush.clearOnPhones")(
    function* (ids: ReadonlyArray<string>, sentAt: number) {
      const left = sentAt + ARRIVES_WITHIN_MS - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Math.max(CLEAR_AFTER_MS, left));
      const cleared = yield* Effect.gen(function* () {
        // One that was put away and is back by now stays.
        const over = yield* Effect.filter(ids, isOver).pipe(Effect.mapError(notPrepared));
        const phones = yield* readState.pipe(
          Effect.flatMap(allowedPhones),
          Effect.mapError(notPrepared),
        );
        if (phones.length > 0 && over.length > 0) {
          yield* postMessages(
            phones.map(({ token }) => ({
              to: token,
              contentAvailable: true,
              // Apple refuses a silent message with a higher one.
              priority: "normal",
              ttl: CLEAR_FOR_SECONDS,
              data: { leadHandled: over },
            })),
          );
        }
        return over;
      }).pipe(retrying);
      if (cleared.length === 0) return;
      const at = yield* Clock.currentTimeMillis;
      yield* updateState((state) => ({
        ...state,
        onPhones: (state.onPhones ?? []).filter(({ id }) => !cleared.includes(id)),
        handled: [...(state.handled ?? []), ...cleared.map((id) => ({ id, at }))].slice(
          -MAX_HANDLED,
        ),
      }));
    },
    Effect.catch((error) =>
      Effect.logWarning("taking a notification off the phone failed", { reason: error._tag }),
    ),
  );

  /** Takes off the phones what is over, and corrects what speaks of too many leads. */
  const settlePhones = Effect.fn("LeadPush.settlePhones")(function* () {
    const state = yield* readState;
    const chains: Array<string> = [];
    const over: Array<{ readonly id: string; readonly at: number }> = [];
    for (const [id, entries] of byId(state.onPhones ?? [])) {
      const [{ at, leads }] = entries as [(typeof entries)[number]];
      const open = yield* allStillWaiting(entries);
      chains.push(...entries.map(({ threadId }) => threadId));
      chains.push(...open.flatMap(({ ask }) => ask.chain));
      if (leaving.has(id)) continue;
      if (open.length === 0) {
        if (!clearing.has(id)) over.push({ id, at });
        continue;
      }
      const asks = open.map(({ ask }) => ask);
      const left = leadsOf(asks);
      if (left === leads) continue;
      const now = yield* Clock.currentTimeMillis;
      yield* updateState((current) => ({
        ...current,
        onPhones: (current.onPhones ?? []).flatMap((entry) => {
          if (entry.id !== id) return [entry];
          const kept = open.find((one) => one.entry.threadId === entry.threadId)?.entry;
          return kept === undefined ? [] : [{ ...kept, leads: left, at: now }];
        }),
      }));
      const phones = yield* allowedPhones(yield* readState);
      if (phones.length === 0) continue;
      leaving.add(id);
      yield* deliver(id, phones, true).pipe(Effect.forkIn(scope));
    }
    if (over.length > 0) {
      const ids = over.map(({ id }) => id);
      for (const id of ids) clearing.add(id);
      yield* clearOnPhones(ids, Math.max(...over.map(({ at }) => at))).pipe(
        Effect.ensuring(Effect.sync(() => ids.forEach((id) => clearing.delete(id)))),
        Effect.forkIn(scope),
      );
    }
    return chains;
  });

  /** Every thread that can end something announced. An event of any other is not looked at. */
  let watched: ReadonlySet<string> = new Set();

  /** Notes what is new. From here on it is not lost: settling takes it off again. */
  const take = Effect.fnUntraced(function* (
    threads: ReadonlyArray<OrchestrationV2ThreadShell | null>,
  ) {
    const sent = new Set((yield* readState).sent);
    const found = yield* Effect.forEach(threads, (thread) => waitingAsk(thread));
    watched = new Set([...watched, ...found.flatMap((ask) => ask?.chain ?? [])]);
    const asks = found.flatMap((ask) => {
      const keys = ask?.keys.filter((key) => !sent.has(key)) ?? [];
      return ask === null || keys.length === 0
        ? []
        : [{ threadId: ask.threadId, keys, shown: null }];
    });
    if (asks.length === 0) return;
    yield* updateState((state) => ({
      ...withSent(
        state,
        asks.flatMap(({ keys }) => keys),
      ),
      waiting: [...(state.waiting ?? []), ...asks],
    }));
  });

  const startedAt = yield* Clock.currentTimeMillis;
  /** When each computer last said that the user is there. */
  const usedAt = new Map<string, number>();
  /** Where the user seems to have gone from what a computer shows, by its id, and since when. */
  let wentOver: ReadonlyMap<string, { readonly to: string; readonly since: number }> = new Map();
  /** The computers that could not show one, and when. */
  const couldNotShow = new Map<string, number>();

  /** Without a phone: a computer is there that does not show it. */
  const mayMove = ({ shown }: NonNullable<PushState["waiting"]>[number]) =>
    devices.hasOther(shown?.deviceId);

  /** Takes the next step for everything that waits, and returns whether to look again soon. */
  const settle = Effect.fn("LeadPush.settle")(function* () {
    const checkedAt = yield* Clock.currentTimeMillis;
    const phoneChains = yield* settlePhones();
    const state = yield* readState;
    const before = state.waiting ?? [];
    if (before.length === 0) {
      watched = new Set(phoneChains);
      return false;
    }
    let changed = false;
    const open: Array<{ readonly entry: (typeof before)[number]; readonly ask: WaitingAsk }> = [];
    for (const entry of before) {
      const still = yield* stillWaiting(entry);
      if (still?.entry.keys.length !== entry.keys.length) changed = true;
      if (still !== null) open.push(still);
    }
    watched = new Set([
      ...phoneChains,
      ...before.map(({ threadId }) => threadId),
      ...open.flatMap(({ ask }) => ask.chain),
    ]);

    const phones = open.length === 0 ? [] : yield* allowedPhones(state);
    const hasPhone = phones.length > 0;
    const answering =
      open.length > 0 && (hasPhone || open.some(({ entry }) => mayMove(entry)))
        ? yield* devices.answering
        : [];
    const now = yield* Clock.currentTimeMillis;
    for (const { deviceId, idleMs } of answering) {
      if (idleMs <= IDLE_MS) usedAt.set(deviceId, now);
    }
    const isStillThere = (deviceId: string) => {
      const device = answering.find((candidate) => candidate.deviceId === deviceId);
      return device !== undefined
        ? device.idleMs <= IDLE_MS
        : now - (usedAt.get(deviceId) ?? startedAt) < GONE_MS;
    };
    const mayPhone = ({ entry }: (typeof open)[number]) => hasPhone && entry.noPhone !== true;
    const openedAt = yield* phoneUse.openedAt;
    const stays = (one: (typeof open)[number]) =>
      one.entry.shown !== null && (!mayPhone(one) || isStillThere(one.entry.shown.deviceId));
    const wentOverBefore = wentOver;
    const wentOverNow = new Map<string, { readonly to: string; readonly since: number }>();
    const next = new Map<(typeof open)[number], Move>();
    for (const one of open) {
      const { shown } = one.entry;
      if (shown === null) continue;
      const move = usedSince({
        shown,
        answering,
        isGone: !isStillThere(shown.deviceId),
        hasPhone: mayPhone(one),
        // Right after a start, an app that was open all along looks as if it was just opened.
        phoneOpenedAt: openedAt - startedAt > GONE_MS ? openedAt : Number.NEGATIVE_INFINITY,
        now,
      });
      if (move === null) continue;
      const to = move.targets[0]?.deviceId ?? "phone";
      const known = wentOverBefore.get(shown.id);
      const since = known?.to === to ? known.since : checkedAt;
      wentOverNow.set(shown.id, { to, since });
      // Nobody comes back to one that is gone, or left for so long.
      const mayComeBack = answering.some(({ deviceId }) => deviceId === shown.deviceId);
      const isGlance = mayComeBack && stays(one) && checkedAt - since < WENT_OVER_MS;
      if (!isGlance) next.set(one, move);
    }
    wentOver = wentOverNow;
    /** Null when it cannot be read now: then these stay as they are, for the next look. */
    const recheck = (group: typeof open) =>
      allStillWaiting(group.map(({ entry }) => entry)).pipe(Effect.orElseSucceed(() => null));
    const kept: Array<(typeof before)[number]> = [];
    const staying = open.filter((one) => !next.has(one) && stays(one));
    for (const [id, known] of Map.groupBy(staying, ({ entry }) => entry.shown?.id)) {
      const shown = known[0]?.entry.shown;
      if (
        id === undefined ||
        shown == null ||
        shown.leads === undefined ||
        shown.leads === leadsOf(known.map(({ ask }) => ask))
      ) {
        kept.push(...known.map(({ entry }) => entry));
        continue;
      }
      // Asking the computers took a while, and what was answered since is not shown again.
      const group = yield* recheck(known);
      if (group === null) {
        kept.push(...known.map(({ entry }) => entry));
        continue;
      }
      if (group.length < known.length) changed = true;
      if (group.length === 0) continue;
      const asks = group.map(({ ask }) => ask);
      const leads = leadsOf(asks);
      const corrected = yield* devices.correct(shown.deviceId, id, shownLead(environmentId, asks));
      if (corrected !== null) changed = true;
      const after = corrected === null ? shown : corrected ? { ...shown, leads } : null;
      kept.push(...group.map(({ entry }) => ({ ...entry, shown: after })));
    }
    const phoneAt = phoneUsedAt((yield* background.snapshot).leases, yield* phoneUse.lastAt, now);
    const moves: Array<Move & { readonly group: typeof open }> = [];
    const left = open.filter((one) => !next.has(one) && !stays(one));
    for (const [canPhone, group] of Map.groupBy(left, mayPhone)) {
      // Without a phone, or refused by the push service, it waits for a computer that can show it.
      const mustWait = !canPhone;
      const found = whereTo({
        devices: answering,
        hasPhone: canPhone,
        phoneUsedAt: phoneAt,
        now,
        startedAt,
      });
      const targets =
        found === "later" || !mustWait
          ? found
          : found.filter(
              ({ deviceId }) =>
                now - (couldNotShow.get(deviceId) ?? Number.NEGATIVE_INFINITY) >= IDLE_MS,
            );
      if (targets === "later" || (mustWait && targets.length === 0))
        kept.push(...group.map(({ entry }) => entry));
      else moves.push({ group, targets, toPhone: canPhone });
    }
    // What one computer shows moves on together.
    const usedElsewhere = open.filter((one) => next.has(one));
    for (const group of Map.groupBy(usedElsewhere, (one) => {
      const move = next.get(one);
      return [move?.toPhone, ...(move?.targets ?? []).map(({ deviceId }) => deviceId)].join();
    }).values()) {
      const move = next.get(group[0]!);
      if (move !== undefined) moves.push({ group, ...move });
    }

    for (const [index, { group: found, targets, toPhone }] of moves.entries()) {
      changed = true;
      const isUsedElsewhere = found.some((one) => next.has(one));
      let group: typeof open | null = found;
      let shown: NonNullable<(typeof before)[number]["shown"]> | null = null;
      for (const device of targets) {
        // Each computer before took a while to answer, and so may the user have.
        group = yield* recheck(group);
        if (group === null || group.length === 0) break;
        const asks = group.map(({ ask }) => ask);
        const leads = leadsOf(asks);
        const id = yield* random.uuidV4();
        if (yield* devices.show(device, id, shownLead(environmentId, asks))) {
          shown = { id, deviceId: device.deviceId, leads };
          couldNotShow.delete(device.deviceId);
          break;
        }
        couldNotShow.set(device.deviceId, now);
        // It may be there all the same, when only the answer is late or lost.
        yield* devices.close(id);
      }
      if (shown === null && group !== null) group = yield* recheck(group);
      if (group === null) {
        kept.push(...found.map(({ entry }) => entry));
        continue;
      }
      if (group.length === 0) continue;
      yield* Effect.logInfo("a lead notification goes out", {
        to: shown?.deviceId ?? (toPhone ? "phone" : isUsedElsewhere ? "stays" : "nobody"),
        from: [...new Set(group.flatMap(({ entry }) => entry.shown?.deviceId ?? []))],
        // Of several tabs in one browser the one used last decides, and it comes first.
        computersIdleMs: Object.fromEntries(
          answering.toReversed().map(({ deviceId, idleMs }) => [deviceId, idleMs]),
        ),
        phoneUsedMsAgo: Number.isFinite(phoneAt) ? now - phoneAt : null,
      });
      if (shown !== null) {
        usedAt.set(shown.deviceId, now);
        const there = isUsedElsewhere ? { ...shown, handedOnAt: now } : shown;
        for (const { entry } of group) kept.push({ ...entry, shown: there });
      } else if (toPhone) {
        const id = yield* random.uuidV4();
        const asks = group.map(({ ask }) => ask);
        const onPhones = asks.map(({ threadId, keys }) => ({
          id,
          at: now,
          leads: leadsOf(asks),
          threadId,
          keys,
        }));
        const later = moves.slice(index + 1).flatMap((move) => move.group);
        // Before sending: a restart in between may lose one, but never doubles it.
        yield* updateState((current) => ({
          ...current,
          waiting: [...kept, ...later.map(({ entry }) => entry)],
          onPhones: [...(current.onPhones ?? []), ...onPhones].slice(-MAX_ON_PHONES),
        }));
        leaving.add(id);
        yield* deliver(id, phones, false).pipe(Effect.forkIn(scope));
      } else {
        for (const { entry } of group) {
          // It could not show it there, and is not asked again every few seconds.
          if (isUsedElsewhere && entry.shown !== null) {
            kept.push({ ...entry, shown: { ...entry.shown, handedOnAt: now } });
          } else kept.push({ ...entry, shown: null });
        }
      }
    }
    if (changed) {
      yield* updateState((current) => ({ ...current, waiting: kept }));
      const showing = new Set(kept.map(({ shown }) => shown?.id));
      const ended = new Set(before.flatMap(({ shown }) => (shown === null ? [] : [shown.id])));
      for (const id of ended) if (!showing.has(id)) yield* devices.close(id);
    }
    // With no other device to move on to, an event says when it is over.
    return kept.some((entry) => mayMove(entry) || (hasPhone && entry.noPhone !== true));
  });

  /** An app is back. It may have missed what ended meanwhile, or lost what it showed. */
  const reconcile = Effect.fn("LeadPush.reconcile")(function* ({
    deviceId,
    showing,
    closeHere,
  }: Extract<Wake, { type: "connected" }>) {
    const shown = ((yield* readState).waiting ?? []).flatMap((entry) => entry.shown ?? []);
    const current = new Set(shown.map(({ id }) => id));
    for (const id of showing) if (!current.has(id)) yield* closeHere(id);
    const lost = shown.filter((one) => one.deviceId === deviceId && !showing.includes(one.id));
    if (lost.length === 0 || devices.isOpenTwice(deviceId)) return;
    const ids = new Set(lost.map(({ id }) => id));
    // No longer the number of leads that wait, so settling puts it there again, quietly.
    yield* updateState((state) => ({
      ...state,
      waiting: (state.waiting ?? []).map((entry) =>
        entry.shown !== null && ids.has(entry.shown.id)
          ? { ...entry, shown: { ...entry.shown, leads: 0 } }
          : entry,
      ),
    }));
  });

  /** Everything but a new question, which waits for others first. */
  const answerWake = Effect.fnUntraced(function* (wake: Exclude<Wake, { type: "asked" }>) {
    if (wake.type === "connected") return yield* reconcile(wake);
    if (wake.type === "undelivered") {
      return yield* updateState(({ onPhones = [], waiting = [], ...state }) => {
        const again = onPhones
          .filter(({ id }) => id === wake.id)
          .map(({ threadId, keys }) => ({
            threadId,
            keys,
            shown: null,
            ...(wake.isRefused ? { noPhone: true } : {}),
          }));
        return {
          ...state,
          onPhones: onPhones.filter(({ id }) => id !== wake.id),
          waiting: [...waiting, ...again],
        };
      });
    }
    // One answer is several events.
    yield* Effect.sleep("500 millis");
    checkQueued = false;
  });

  const collect = Effect.fnUntraced(function* (first: ThreadId) {
    const threadIds = new Set([first]);
    const until = (yield* Clock.currentTimeMillis) + LONGEST_WAIT_MS;
    for (;;) {
      const left = until - (yield* Clock.currentTimeMillis);
      const next = yield* Queue.take(queue).pipe(
        Effect.timeoutOption(Math.max(0, Math.min(QUIET_MS, left))),
      );
      if (Option.isNone(next)) break;
      if (next.value.type === "asked") {
        threadIds.add(next.value.threadId);
        continue;
      }
      yield* answerWake(next.value);
      yield* settle();
    }
    const threads = yield* Effect.forEach(threadIds, (id) =>
      projections.getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
    );
    yield* take(threads);
  });

  /** For what was asked just before the server stopped. */
  const catchUp = Effect.gen(function* () {
    yield* Effect.sleep(QUIET_MS);
    const state = yield* readState;
    const asking = yield* allAsking;
    if (state.waiting !== undefined || state.phones.length > 0) return yield* take(asking);
    // The first start with nobody to notify: what waits by now is no news to anyone.
    const now = yield* Clock.currentTimeMillis;
    yield* updateState((current) => ({
      ...withSent(
        current,
        asking.flatMap((thread) => askKeys(thread, now)),
      ),
      waiting: [],
    }));
  });

  const guarded = <E, R>(effect: Effect.Effect<unknown, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("notifying about questions failed", { cause }).pipe(Effect.as(true)),
      ),
    );
  const work = Effect.gen(function* () {
    yield* guarded(catchUp);
    for (;;) {
      const next = (yield* guarded(settle()))
        ? yield* Queue.take(queue).pipe(Effect.timeoutOption(CHECK_EVERY))
        : Option.some(yield* Queue.take(queue));
      if (Option.isNone(next)) continue;
      const wake = next.value;
      yield* guarded(wake.type === "asked" ? collect(wake.threadId) : answerWake(wake));
    }
  });

  if (enabled) {
    const snoozes = makeSnoozeClock(projections, (threadId) =>
      Queue.offer(queue, { type: "asked", threadId }),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
        Effect.andThen(
          snoozes.note(event),
          mayAskUser(event)
            ? Queue.offer(queue, { type: "asked", threadId: event.threadId })
            : watched.has(event.threadId) && mayEndAsk(event)
              ? queueCheck
              : Effect.void,
        ),
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("lead push event stream failed", { cause })),
      ),
    );
    yield* forkParked(guarded(snoozes.run));
    yield* forkParked(work);
  }

  const set = Effect.fn("LeadPush.set")(
    function* (
      sessionId: string,
      { token, on, includeQuestion, answers: canAnswer = false }: LeadPushSetInput,
    ) {
      if (!on) {
        yield* forget([token]);
        return {};
      }
      if (!enabled) {
        return yield* new LeadPushError({ message: "This server does not send notifications." });
      }
      const { phones } = yield* readState;
      const known = phones.find((phone) => phone.token === token);
      const sameSession = known?.sessionId === sessionId;
      // A new sign-in gets a new key, so an old one ends with the session it was made for.
      const answers = !canAnswer
        ? undefined
        : ((sameSession ? known?.answers : undefined) ?? {
            phoneId: yield* random.uuidV4(),
            key: Buffer.from(yield* random.randomBytes(32)).toString("base64"),
          });
      const result = answers === undefined ? {} : { answers };
      // A phone says this each time it connects.
      if (
        sameSession &&
        known?.includeQuestion === includeQuestion &&
        known.answers?.phoneId === answers?.phoneId
      ) {
        return result;
      }
      // The user has the app open, so what waits already is no news.
      const now = yield* Clock.currentTimeMillis;
      const waiting =
        phones.length > 0 ? [] : (yield* allAsking).flatMap((thread) => askKeys(thread, now));
      yield* updateState((state) =>
        withSent(
          {
            ...state,
            // Nor is what still looks for a computer.
            waiting:
              phones.length > 0
                ? state.waiting
                : state.waiting?.map((entry) =>
                    entry.shown === null ? { ...entry, noPhone: true } : entry,
                  ),
            phones: [
              ...state.phones.filter((phone) => phone.token !== token),
              {
                token,
                sessionId,
                includeQuestion,
                ...result,
                asked: state.phones.find((phone) => phone.token === token)?.asked,
                watch:
                  sameSession && includeQuestion && answers
                    ? state.phones.find((phone) => phone.answers?.phoneId === answers.phoneId)
                        ?.watch
                    : undefined,
              },
            ],
          },
          waiting,
        ),
      );
      yield* queueCheck;
      return result;
    },
    Effect.mapError((error) =>
      error._tag === "LeadPushError"
        ? error
        : new LeadPushError({ message: "Failed to save the notification setting.", cause: error }),
    ),
  );

  const test = Effect.fn("LeadPush.test")(
    function* (token: string) {
      if (!(yield* readState).phones.some((phone) => phone.token === token)) {
        return "unregistered" as const;
      }
      const message = {
        title: "T3 Code",
        body: "This is a test notification.",
        path: NEEDS_YOU_PATH,
      };
      return yield* Effect.gen(function* () {
        const tickets = yield* send([{ token, message }]);
        const [ticket] = tickets;
        if (ticket === undefined) return "refused" as const;
        if (ticket.id === undefined) return problemOf(ticket);
        for (let tries = 0; tries < 4; tries += 1) {
          yield* Effect.sleep("2 seconds");
          const receipt = (yield* receiptsOf(tickets))[ticket.id];
          if (receipt !== undefined) return problemOf(receipt);
        }
        return null;
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            error._tag === "ExpoRefused" ? ("refused" as const) : ("unreachable" as const),
          ),
        ),
      );
    },
    Effect.mapError(
      (cause) => new LeadPushError({ message: "Failed to read the notification setting.", cause }),
    ),
  );

  const giveAnswer = Effect.fnUntraced(function* <E, R>(
    target:
      | LeadAnswer
      | {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
          readonly answers: WatchAnswersMap;
        },
    dispatch: (command: OrchestrationV2Command) => Effect.Effect<unknown, E, R>,
    watch = false,
  ): Effect.fn.Return<LeadAnswerOutcome, E | ProjectionStore.ProjectionStoreV2Error, R> {
    const { threadId, requestId } = target;
    const read = projections.getRuntimeResponseContext(threadId, requestId);
    const { request, item } = yield* read;
    if (request === undefined) return "over";
    const command =
      item?.type === "user_input_request"
        ? "answers" in target
          ? watchAnswersCommand(target, item.questions)
          : answerCommand(target, item.questions, watch)
        : null;
    if (command === null) return request.status === "pending" ? "refused" : "over";
    // One that arrives again is accepted as well, but nobody used the phone for it.
    const accepted = Effect.as(
      request.status === "pending" ? phoneUse.note : Effect.void,
      "accepted" as const,
    );
    /** Null when it is taken, now or before. */
    const failureOf = (attempt: OrchestrationV2Command) =>
      dispatch(attempt).pipe(Effect.as(null), Effect.catch(Effect.succeed));
    for (let tries = 0; tries < MAX_ANSWER_TRIES; tries += 1) {
      const attempt =
        tries === 0
          ? command
          : { ...command, commandId: CommandId.make(`${command.commandId}:${tries}`) };
      const failure = yield* failureOf(attempt);
      if (failure === null) return yield* accepted;
      // The engine repeats a refusal for good, though its reason may be gone. The next id is only
      // tried after this one was refused, and a question ends once, so two never both count.
      if (isRefusedBefore(failure)) continue;
      if ((yield* read).request?.status === "pending") {
        return isRefusedNow(failure) ? "refused" : yield* Effect.fail(failure);
      }
      // It may have been this very answer, stored before something after it failed.
      const again = yield* failureOf(attempt);
      if (again === null) return yield* accepted;
      return isRefusedBefore(again) ? "over" : yield* Effect.fail(again);
    }
    return "refused";
  });

  const answer: LeadPush["Service"]["answer"] = Effect.fn("LeadPush.answer")(function* (
    { phoneId, signature, body },
    dispatch,
  ) {
    const state = yield* readState;
    const phone = state.phones.find(({ answers }) => answers?.phoneId === phoneId);
    const key = phone?.answers?.key;
    if (phone === undefined || key === undefined || !isSignedWith(key, body, signature)) {
      return null;
    }
    const [session] = yield* sessionsOf([phone.sessionId]);
    if (!mayAnswer(session, yield* Clock.currentTimeMillis)) return null;
    const watch = Option.getOrNull(decodeWatchRequest(body));
    if (watch) {
      const match = phone.watch?.find((one) => one.ref === watch.watch);
      if (!match || !phone.includeQuestion) return null;
      const { threadId, requestId } = match;
      // Set only once the other machine has the thread, which asks the question from then on.
      const shell = yield* projections.getThreadShell(threadId);
      if (shell?.handoff?.state === "departed") {
        return { outcome: "over" as const, proof: outcomeProof(key, signature, "over") };
      }
      if (watch.action === "messages") {
        if (!mayReadContext(session)) return null;
        const { request, item } = yield* projections.getRuntimeResponseContext(threadId, requestId);
        if (request?.status !== "pending" || item?.type !== "user_input_request") {
          const outcome = request?.status === "pending" ? ("refused" as const) : ("over" as const);
          return { outcome, proof: outcomeProof(key, signature, outcome) };
        }
        const askedAt =
          request.createdAt == null ? null : DateTime.toEpochMillis(request.createdAt);
        const contextMessages = yield* loadWatchContext(threadId, requestId, askedAt);
        const sealed = sealWatchMessages(
          key,
          signature,
          yield* random.randomBytes(12),
          contextMessages,
        );
        return {
          outcome: "messages" as const,
          sealed,
          proof: outcomeProof(key, signature, "messages"),
        };
      }
      if (!watch.answer && !watch.answers) {
        const { request, item } = yield* projections.getRuntimeResponseContext(threadId, requestId);
        const pending = request?.status === "pending";
        let contextCount = 0;
        if (pending && watch.full === true && mayReadContext(session)) {
          const askedAt =
            request.createdAt == null ? null : DateTime.toEpochMillis(request.createdAt);
          contextCount = (yield* loadWatchContext(threadId, requestId, askedAt)).length;
        }
        const sealed =
          pending && item?.type === "user_input_request"
            ? sealWatchQuestion(key, signature, yield* random.randomBytes(12), item.questions, {
                full: watch.full === true,
                contextCount,
              })
            : undefined;
        if (sealed)
          return {
            outcome: "question" as const,
            sealed,
            proof: outcomeProof(key, signature, "question"),
          };
        const outcome = pending ? ("refused" as const) : ("over" as const);
        return { outcome, proof: outcomeProof(key, signature, outcome) };
      }
      const outcome = yield* giveAnswer(
        watch.answers !== undefined
          ? { threadId, requestId, answers: watch.answers }
          : { threadId, requestId, answer: watch.answer! },
        (command) => dispatch(AuthSessionId.make(phone.sessionId), command),
        true,
      );
      return { outcome, proof: outcomeProof(key, signature, outcome) };
    }
    const given = Option.getOrNull(decodeLeadAnswer(body));
    const outcome =
      given === null || phone.asked?.includes(given.requestId) !== true
        ? "refused"
        : yield* giveAnswer(given, (command) =>
            dispatch(AuthSessionId.make(phone.sessionId), command),
          );
    return { outcome, proof: outcomeProof(key, signature, outcome) };
  });

  const over = Effect.fn("LeadPush.over")(
    (ids: ReadonlyArray<string>) => Effect.filter(ids, isOver),
    Effect.mapError(
      (cause) => new LeadPushError({ message: "Failed to look up the notifications.", cause }),
    ),
  );
  const connect = (deviceId: string, showing: ReadonlyArray<string> | undefined) =>
    devices.connect(deviceId, (closeHere) =>
      showing === undefined
        ? queueCheck
        : Queue.offer(queue, { type: "connected", deviceId, showing, closeHere }),
    );

  return LeadPush.of({
    set,
    test,
    answer,
    over,
    devices: enabled ? { connect, reply: devices.reply } : null,
  });
});

export const layer = Layer.effect(LeadPush, make).pipe(Layer.provide(ProjectionStore.layer));

const unavailable = Effect.fail(
  new LeadPushError({ message: "This server does not send notifications." }),
);

/** Optional, because upstream's server tests build the handlers without this service. */
export const makeLeadPushWsHandlers = Effect.fnUntraced(function* (sessionId: string) {
  const push = Option.getOrNull(yield* Effect.serviceOption(LeadPush));
  return {
    [LEAD_THREAD_WS_METHODS.leadPushSet]: (input: LeadPushSetInput) =>
      push === null ? unavailable : push.set(sessionId, input),
    [LEAD_THREAD_WS_METHODS.leadPushTest]: ({ token }: { readonly token: string }) =>
      push === null ? unavailable : push.test(token).pipe(Effect.map((problem) => ({ problem }))),
    [LEAD_THREAD_WS_METHODS.leadNotifyConnect]: (input: {
      readonly deviceId: string;
      readonly showing?: ReadonlyArray<string> | undefined;
    }) => {
      const events = push?.devices?.connect(input.deviceId, input.showing);
      if (events === undefined) return Stream.fromEffect(unavailable);
      // Says which computer the ids in the log of each choice are.
      return Stream.unwrap(
        Effect.logInfo("a computer can show lead notifications", {
          deviceId: input.deviceId,
          sessionId,
        }).pipe(Effect.as(events)),
      );
    },
    [LEAD_THREAD_WS_METHODS.leadNotifyOver]: ({ ids }: { readonly ids: ReadonlyArray<string> }) =>
      push === null ? unavailable : push.over(ids).pipe(Effect.map((over) => ({ ids: over }))),
    [LEAD_THREAD_WS_METHODS.leadNotifyReply]: (reply: LeadNotifyReply) =>
      (push?.devices?.reply(reply) ?? Effect.void).pipe(Effect.as({})),
  };
});
