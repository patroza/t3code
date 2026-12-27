/**
 * Fork: notifies the user when something under one of this server's leads starts to wait for them:
 * on the computer they use, or else on their phone. The phone is reached through Expo's push
 * service, which holds the app's Apple key, so a server needs nothing but the phone's address.
 * Off unless T3CODE_FEATURE_FLAGS lists `lead_push`.
 */
import type { ClientActivityLease } from "@t3tools/contracts/background";
import { type EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  LEAD_THREAD_WS_METHODS,
  type LeadNotifyReply,
  LeadPushError,
  type LeadPushProblem,
  type LeadPushSetInput,
} from "@t3tools/contracts/leadThreadRpc";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import { isLeadThread, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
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

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import { isLinkedLead } from "./LeadFamilyFork.ts";
import * as LeadNotifyDevices from "./LeadNotifyDevicesFork.ts";
import { mayAskUser } from "./LeadThreadReturnFork.ts";
import { flagIs, leadThreadsOn } from "./LeadThreadTurnFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push";
/** Holds the phones' addresses, so it lives with the secrets and not in the database. */
const STATE_SECRET = "fork-lead-push";
const NEEDS_YOU_PATH = "/needs-you";

/** A question answered within this time notifies nobody, and later ones join the first. */
const QUIET_MS = 8_000;
const LONGEST_WAIT_MS = 30_000;
/** Without input for this long, the user is no longer at that computer. */
const IDLE_MS = 3 * 60_000;
/** A closed app, a sleeping laptop or a lost connection may be back within this time. */
const GONE_MS = 60_000;
/** How often the computer that shows a notification is asked whether the user is still there. */
const CHECK_EVERY = "15 seconds";
/** A phone app on screen says so only every 75 seconds, so it counts as used this recently. */
const PHONE_USED_MS = 30_000;
const MAX_SENT_KEYS = 500;
const MAX_QUESTION_LENGTH = 160;

const isFlagOn = (env: NodeJS.ProcessEnv): boolean =>
  flagIs(env, "lead_push", "true|1|yes|on") ||
  /(?:^|,)\s*lead_push\s*(?:,|$)/i.test(env.T3CODE_FEATURE_FLAGS ?? "");

export const leadPushEnabled = Effect.map(
  HostProcess.Environment,
  (env) => leadThreadsOn() && isFlagOn(env),
);

const PushState = Schema.Struct({
  phones: Schema.Array(
    Schema.Struct({
      token: Schema.String,
      sessionId: Schema.String,
      includeQuestion: Schema.Boolean,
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
        shown: Schema.NullOr(Schema.Struct({ id: Schema.String, deviceId: Schema.String })),
      }),
    ),
  ),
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

interface PushMessage {
  readonly title: string;
  readonly body: string;
  readonly path: string;
}

interface WaitingAsk {
  readonly threadId: ThreadId;
  readonly keys: ReadonlyArray<string>;
  /** The text of each question by its key. An approval has none. */
  readonly questions: ReadonlyMap<string, string>;
  readonly lead: WaitingLead;
}

interface WaitingLead {
  /** Its own id, or the tag naming it when only another machine knows the lead. */
  readonly id: string;
  readonly title: string | null;
  readonly path: string;
  /** Set when it is on another machine. */
  readonly environmentId?: EnvironmentId;
}

/** When the phone app was last on screen, as far as it said so. */
const phoneUsedAt = (clients: ReadonlyArray<ClientActivityLease>, now: number): number =>
  Math.max(
    Number.NEGATIVE_INFINITY,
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
    requestId: isActionKey(ask.threadId, key) ? null : RuntimeRequestId.make(key),
  };
}

/** Expo, Apple and the lock screen see this: the lead's name, and the question if the user wants. */
function pushMessage(asks: ReadonlyArray<WaitingAsk>, includeQuestion: boolean): PushMessage {
  const leads = new Map(asks.map(({ lead }) => [lead.id, lead]));
  const [first] = asks;
  if (first === undefined || leads.size > 1) {
    return { title: "T3 Code", body: `${leads.size} leads need you`, path: NEEDS_YOU_PATH };
  }
  const { title, path } = first.lead;
  const question = includeQuestion ? (onlyAsk(asks)?.question ?? null) : null;
  return title === null
    ? { title: "T3 Code", body: question ?? "A lead needs you", path }
    : { title, body: question ?? "Needs you", path };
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
    question: ask?.question ?? null,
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

const askKeys = (thread: OrchestrationV2ThreadShell): ReadonlyArray<string> => {
  const request = thread.pendingRuntimeRequest;
  if (leadAskKind(thread) !== "action" && request !== null) {
    const open = (request.open ?? []).filter(({ kind }) => kind !== "auth_refresh");
    return open.length === 0 ? [request.id] : open.map(({ id }) => id);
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

const questionsOf = (thread: OrchestrationV2ThreadShell): ReadonlyMap<string, string> =>
  new Map(
    (thread.pendingRuntimeRequest?.open ?? []).flatMap(({ id, questions }) => {
      const text = questionPreview(questions?.[0]?.question ?? "");
      return text === "" ? [] : [[id, shortened(text)] as const];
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
    ) => Effect.Effect<void, LeadPushError>;
    /** Sends one test and waits for what Apple said, as far as Expo knows it by then. */
    readonly test: (token: string) => Effect.Effect<LeadPushProblem | null, LeadPushError>;
    /** Null when this server does not notify. */
    readonly devices: Effect.Success<typeof LeadNotifyDevices.make> | null;
  }
>()("t3/orchestration-v2/LeadPushFork/LeadPush") {}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const background = yield* BackgroundPolicy.BackgroundPolicy;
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
  const leadOf = Effect.fnUntraced(function* (asking: OrchestrationV2ThreadShell) {
    const seen = new Set<string>();
    let thread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "title" | "tags" | "lineage" | "delegatedFrom"
    > = asking;
    while (!seen.has(thread.id)) {
      seen.add(thread.id);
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
      } else if (from != null && isLinkedLead(from)) {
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

  const waitingAsk = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell | null) {
    if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) return null;
    if (leadAskKind(thread) === null) return null;
    const lead: WaitingLead | null = yield* leadOf(thread);
    if (lead === null) return null;
    return {
      threadId: thread.id,
      keys: askKeys(thread),
      questions: questionsOf(thread),
      lead,
    } satisfies WaitingAsk;
  });

  const allAsking = Effect.gen(function* () {
    const { threads } = yield* projections.getShellSnapshot({ location: "active" });
    return threads.filter((thread) => leadAskKind(thread) !== null);
  });

  const post = Effect.fnUntraced(function* (path: "send" | "getReceipts", body: unknown) {
    const response = yield* HttpClientRequest.post(`${EXPO_PUSH_URL}/${path}`).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
    );
    if (response.status !== 200) return yield* new ExpoRefused({ status: response.status });
    return yield* response.json;
  }, Effect.timeout("15 seconds"));

  const send = (
    messages: ReadonlyArray<{ readonly token: string; readonly message: PushMessage }>,
  ) =>
    post(
      "send",
      messages.map(({ token, message: { title, body, path } }) => ({
        to: token,
        title,
        body,
        sound: "default",
        priority: "high",
        data: { deepLink: path },
      })),
    ).pipe(
      Effect.flatMap(decodeTickets),
      Effect.map(({ data }) => data),
    );

  const receiptsOf = (tickets: ReadonlyArray<ExpoTicket>) => {
    const ids = tickets.flatMap(({ id }) => (id === undefined ? [] : [id]));
    return ids.length === 0
      ? Effect.succeed<Readonly<Record<string, ExpoTicket>>>({})
      : post("getReceipts", { ids }).pipe(
          Effect.flatMap(decodeReceipts),
          Effect.map(({ data }) => data),
        );
  };

  /** Expo's answer comes in two parts: whether it took the message, and later what Apple said. */
  const deliver = Effect.fn("LeadPush.deliver")(
    function* (messages: Parameters<typeof send>[0]) {
      const tickets = yield* send(messages).pipe(
        Effect.retry({
          schedule: Schedule.exponential("2 seconds"),
          times: 5,
          // Not after a timeout, because Expo may have taken that one.
          while: (error) =>
            error._tag === "HttpClientError" ||
            (error._tag === "ExpoRefused" && (error.status === 429 || error.status >= 500)),
        }),
      );
      yield* Effect.sleep("30 seconds");
      const receipts = yield* receiptsOf(tickets);
      const gone: Array<string> = [];
      for (const [index, ticket] of tickets.entries()) {
        const problem = problemOf(
          ticket.id === undefined ? ticket : (receipts[ticket.id] ?? ticket),
        );
        if (problem === null) continue;
        const token = messages[index]?.token;
        if (problem === "unregistered" && token !== undefined) gone.push(token);
        else yield* Effect.logWarning("a phone notification was not delivered", { problem });
      }
      if (gone.length > 0) yield* forget(gone);
    },
    // Only the kind of failure: the request in the cause holds the phone's address.
    Effect.catch((error) =>
      Effect.logWarning("sending a phone notification failed", { reason: error._tag }),
    ),
  );

  /** A phone whose access was taken away gets nothing more. */
  const allowedPhones = Effect.fnUntraced(function* ({ phones }: PushState) {
    if (phones.length === 0) return phones;
    const revoked = yield* sql<{ readonly id: string }>`
      SELECT session_id AS id FROM auth_sessions
      WHERE revoked_at IS NOT NULL AND ${sql.in(
        "session_id",
        phones.map(({ sessionId }) => sessionId),
      )}
    `;
    if (revoked.length === 0) return phones;
    const ids = new Set(revoked.map(({ id }) => id));
    yield* forget(phones.filter(({ sessionId }) => ids.has(sessionId)).map(({ token }) => token));
    return phones.filter(({ sessionId }) => !ids.has(sessionId));
  });

  /** Notes what is new. From here on it is not lost: settling takes it off again. */
  const take = Effect.fnUntraced(function* (
    threads: ReadonlyArray<OrchestrationV2ThreadShell | null>,
  ) {
    const sent = new Set((yield* readState).sent);
    const asks = (yield* Effect.forEach(threads, waitingAsk)).flatMap((ask) => {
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

  /** Takes the next step for everything that waits, and returns whether something still does. */
  const settle = Effect.fn("LeadPush.settle")(function* () {
    const state = yield* readState;
    const before = state.waiting ?? [];
    if (before.length === 0) return false;
    let changed = false;
    const open: Array<{ readonly entry: (typeof before)[number]; readonly ask: WaitingAsk }> = [];
    for (const entry of before) {
      const ask = yield* waitingAsk(yield* projections.getThreadShell(entry.threadId));
      const keys = ask?.keys.filter((key) => entry.keys.includes(key)) ?? [];
      if (keys.length !== entry.keys.length) changed = true;
      if (ask !== null && keys.length > 0) {
        open.push({ entry: { ...entry, keys }, ask: { ...ask, keys } });
      }
    }

    const phones = open.length === 0 ? [] : yield* allowedPhones(state);
    const hasPhone = phones.length > 0;
    const answering =
      open.length > 0 && (hasPhone || open.some(({ entry }) => entry.shown === null))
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
    const stays = ({ entry: { shown } }: (typeof open)[number]) =>
      shown !== null && (!hasPhone || isStillThere(shown.deviceId));
    const kept = open.filter(stays).map(({ entry }) => entry);
    const moving = open.filter((one) => !stays(one));

    if (moving.length > 0) {
      const asks = moving.map(({ ask }) => ask);
      const targets = whereTo({
        devices: answering,
        hasPhone,
        phoneUsedAt: phoneUsedAt((yield* background.snapshot).leases, now),
        now,
        startedAt,
      });
      if (targets === "later") {
        kept.push(...moving.map(({ entry }) => entry));
      } else {
        changed = true;
        let shown: { readonly id: string; readonly deviceId: string } | null = null;
        for (const device of targets) {
          const id = yield* random.uuidV4();
          if (yield* devices.show(device, id, shownLead(environmentId, asks))) {
            shown = { id, deviceId: device.deviceId };
            break;
          }
        }
        if (shown !== null) {
          usedAt.set(shown.deviceId, now);
          for (const { entry } of moving) kept.push({ ...entry, shown });
        }
        if (shown === null && hasPhone) {
          // Off the list before sending: a restart in between may lose one, but never doubles it.
          yield* updateState((current) => ({ ...current, waiting: kept }));
          yield* deliver(
            phones.map(({ token, includeQuestion }) => ({
              token,
              message: pushMessage(asks, includeQuestion),
            })),
          ).pipe(Effect.forkIn(scope));
        }
      }
    }
    if (changed) {
      yield* updateState((current) => ({ ...current, waiting: kept }));
      const showing = new Set(kept.map(({ shown }) => shown?.id));
      const ended = new Set(before.flatMap(({ shown }) => (shown === null ? [] : [shown.id])));
      for (const id of ended) if (!showing.has(id)) yield* devices.close(id);
    }
    return kept.length > 0;
  });

  const queue = yield* Queue.unbounded<ThreadId>();
  const collect = Effect.fnUntraced(function* (first: ThreadId) {
    const threadIds = new Set([first]);
    const until = (yield* Clock.currentTimeMillis) + LONGEST_WAIT_MS;
    for (;;) {
      const left = until - (yield* Clock.currentTimeMillis);
      const next = yield* Queue.take(queue).pipe(
        Effect.timeoutOption(Math.max(0, Math.min(QUIET_MS, left))),
      );
      if (Option.isNone(next)) break;
      threadIds.add(next.value);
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
    yield* updateState((current) => ({
      ...withSent(current, asking.flatMap(askKeys)),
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
      if (Option.isSome(next)) yield* guarded(collect(next.value));
    }
  });

  if (enabled) {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
        mayAskUser(event) ? Queue.offer(queue, event.threadId) : Effect.void,
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("lead push event stream failed", { cause })),
      ),
    );
    yield* forkParked(work);
  }

  const set = Effect.fn("LeadPush.set")(
    function* (sessionId: string, { token, on, includeQuestion }: LeadPushSetInput) {
      if (!on) return yield* forget([token]);
      if (!enabled) {
        return yield* new LeadPushError({ message: "This server does not send notifications." });
      }
      const { phones } = yield* readState;
      // A phone says this each time it connects.
      if (
        phones.some(
          (phone) =>
            phone.token === token &&
            phone.sessionId === sessionId &&
            phone.includeQuestion === includeQuestion,
        )
      ) {
        return;
      }
      // The user has the app open, so what waits already is no news.
      const waiting = phones.length > 0 ? [] : (yield* allAsking).flatMap(askKeys);
      yield* updateState((state) =>
        withSent(
          {
            ...state,
            phones: [
              ...state.phones.filter((phone) => phone.token !== token),
              { token, sessionId, includeQuestion },
            ],
          },
          waiting,
        ),
      );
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

  return LeadPush.of({ set, test, devices: enabled ? devices : null });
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
      push === null ? unavailable : push.set(sessionId, input).pipe(Effect.as({})),
    [LEAD_THREAD_WS_METHODS.leadPushTest]: ({ token }: { readonly token: string }) =>
      push === null ? unavailable : push.test(token).pipe(Effect.map((problem) => ({ problem }))),
    [LEAD_THREAD_WS_METHODS.leadNotifyConnect]: ({ deviceId }: { readonly deviceId: string }) =>
      push?.devices?.connect(deviceId) ?? Stream.fromEffect(unavailable),
    [LEAD_THREAD_WS_METHODS.leadNotifyReply]: (reply: LeadNotifyReply) =>
      (push?.devices?.reply(reply) ?? Effect.void).pipe(Effect.as({})),
  };
});
