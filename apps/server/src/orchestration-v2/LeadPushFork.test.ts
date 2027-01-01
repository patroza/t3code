// oxlint-disable-next-line effecttsgo/node-builtin-import -- the phone's side of the signature
import * as NodeCrypto from "node:crypto";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type { ClientActivityLease } from "@t3tools/contracts/background";
import {
  AuthSessionId,
  EnvironmentId,
  RpcClientId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { LeadNotifyEvent } from "@t3tools/contracts/leadThreadRpc";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import { snoozeTag } from "@t3tools/shared/questionSnooze";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { PhoneUse, withPhoneUse } from "../background/phoneUseFork.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { noteLinkedSender } from "./LeadFamilyFork.ts";
import * as LeadPushFork from "./LeadPushFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const PHONE = "ExponentPushToken[phone]";
const LEAD_PATH = "/threads/here/lead";

interface Sent {
  readonly to: string;
  readonly collapseId?: string;
  readonly interruptionLevel?: string;
  readonly contentAvailable?: boolean;
  readonly priority?: string;
  readonly sound?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  readonly data: {
    readonly deepLink: string;
    readonly leadNotify?: { readonly id: string; readonly environmentId: string };
    readonly leadHandled?: ReadonlyArray<string>;
    readonly leadWatch?: string;
    readonly leadAnswer?: { readonly threadId: string; readonly requestId: string };
  };
  readonly categoryId?: string;
}

const thread = (id: string, over: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id: ThreadId.make(id),
    title: id,
    status: "running",
    activeRunId: null,
    pendingRuntimeRequest: null,
    archivedAt: null,
    deletedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    ...over,
  }) as unknown as OrchestrationV2ThreadShell;
const lead = (id: string) => thread(id, { tags: [LEAD_THREAD_TAG], title: `Lead ${id}` });
const under = (parent: string): Partial<OrchestrationV2ThreadShell> => ({
  lineage: {
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
    rootThreadId: ThreadId.make(parent),
  },
});
const asking = (...ids: ReadonlyArray<string>) =>
  ({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(ids[0]!),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(0),
      open: ids.map((id) => ({
        id,
        kind: "user_input",
        createdAt: "1970-01-01T00:00:00.000Z",
        responseCapability: { type: "message" },
        questions: [{ id: "answer", options: [], question: "Ship the secret plan?" }],
      })),
    },
  }) as unknown as Partial<OrchestrationV2ThreadShell>;

const makeServer = Effect.fnUntraced(function* (
  options: {
    readonly flags?: string;
    readonly secrets?: Map<string, Uint8Array>;
    readonly error?: string;
    /** Expo cannot be reached while it says so. */
    readonly isOffline?: () => boolean;
    /** The database cannot be read while it says so. */
    readonly isUnreadable?: () => boolean;
    /** Leaves it in its first minute, in which it waits for computers to reconnect. */
    readonly justStarted?: boolean;
  } = {},
) {
  const threads = new Map<string, OrchestrationV2ThreadShell>();
  const put = (...all: ReadonlyArray<OrchestrationV2ThreadShell>) => {
    for (const each of all) threads.set(each.id, each);
  };
  put(lead("lead"));
  const secrets = options.secrets ?? new Map<string, Uint8Array>();
  const sent: Array<ReadonlyArray<Sent>> = [];
  const clients: Array<ClientActivityLease> = [];
  const activity = withPhoneUse({
    snapshot: Effect.map(Clock.currentTimeMillis, (now) => ({
      leases: clients.filter(({ expiresAt }) => DateTime.toEpochMillis(expiresAt) > now),
    })),
    reportClientActivity: (_session: string, _connection: string, input: { visible: boolean }) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const updatedAt = DateTime.makeUnsafe(now);
        const expiresAt = DateTime.makeUnsafe(now + 120_000);
        clients.splice(0, clients.length, {
          ...input,
          updatedAt,
          expiresAt,
        } as unknown as ClientActivityLease);
      }),
    removeRpcClient: () => Effect.sync(() => void (clients.length = 0)),
  } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]);
  const phoneConnection = [AuthSessionId.make("session"), RpcClientId.make(1)] as const;
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const asked = new Map<string, { readonly questions?: ReadonlyArray<unknown> | undefined }>();
  const threadRecords = new Map<
    string,
    {
      readonly messages: ReadonlyArray<unknown>;
      readonly turnItems: ReadonlyArray<unknown>;
    }
  >();
  const setRecords = (
    threadId: string,
    records: {
      readonly messages?: ReadonlyArray<unknown>;
      readonly turnItems?: ReadonlyArray<unknown>;
    },
  ) => {
    threadRecords.set(threadId, {
      messages: records.messages ?? [],
      turnItems: records.turnItems ?? [],
    });
  };
  const find = (id: ThreadId) =>
    Effect.suspend(() =>
      options.isUnreadable?.()
        ? Effect.fail({ _tag: "ProjectionStoreReadError" })
        : Effect.succeed(threads.get(id) ?? null),
    );

  const context = yield* Layer.build(
    Layer.effect(LeadPushFork.LeadPush, LeadPushFork.make).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () => Stream.fromQueue(events),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadShell: find,
            findThread: find,
            getRuntimeResponseContext: (threadId: ThreadId, requestId: string) =>
              Effect.sync(() => {
                const open = threads.get(threadId)?.pendingRuntimeRequest?.open ?? [];
                const pending = open.find(({ id }) => id === requestId);
                if (pending !== undefined) asked.set(requestId, pending);
                const known = asked.get(requestId);
                return known === undefined
                  ? { request: undefined, item: undefined }
                  : {
                      request: {
                        status: pending === undefined ? "resolved" : "pending",
                        createdAt: DateTime.makeUnsafe(1_000_000),
                      },
                      item: { type: "user_input_request", questions: known.questions },
                    };
              }),
            getThreadRecords: (threadId: ThreadId) =>
              Effect.sync(() => {
                const found = threads.get(threadId);
                const extra = threadRecords.get(threadId) ?? { messages: [], turnItems: [] };
                return {
                  thread: found ?? thread(threadId),
                  messages: extra.messages,
                  turnItems: extra.turnItems,
                };
              }),
            getShellSnapshot: () => Effect.sync(() => ({ threads: [...threads.values()] })),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ServerSecretStore.ServerSecretStore, {
            get: (name: string) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
            set: (name: string, value: Uint8Array) => Effect.sync(() => secrets.set(name, value)),
          } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
          Layer.succeed(BackgroundPolicy.BackgroundPolicy, activity.policy),
          Layer.succeed(PhoneUse, activity.phoneUse),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("here")),
          } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
          Layer.succeed(HostProcess.Environment, {
            T3CODE_FEATURE_FLAGS: options.flags ?? "lead_push",
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                assert.isTrue(request.url.startsWith("https://exp.host/--/api/v2/push/"));
                const body = JSON.parse(
                  new TextDecoder().decode((request.body as { readonly body: Uint8Array }).body),
                );
                const answer = {
                  status: options.error === undefined ? "ok" : "error",
                  details: { error: options.error },
                };
                if (options.isOffline?.()) {
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
                }
                if (request.url.endsWith("/send")) sent.push(body);
                const data = request.url.endsWith("/send")
                  ? body.map(() => ({ status: "ok", id: "ticket" }))
                  : { ticket: answer };
                return HttpClientResponse.fromWeb(request, Response.json({ data }));
              }),
            ),
          ),
        ),
      ),
    ),
  );
  const push = yield* LeadPushFork.LeadPush.pipe(Effect.provideContext(context));
  if (options.justStarted !== true) yield* TestClock.adjust("61 seconds");
  return {
    push,
    secrets,
    sent,
    clients,
    /** The phone's app comes on screen or leaves it, as the app itself reports it. */
    phone: (visible: boolean) =>
      activity.policy.reportClientActivity(...phoneConnection, {
        clientId: "phone",
        clientKind: "mobile",
        visible,
        focused: visible,
        recentlyInteracted: visible,
        scopes: [],
        observedAt: DateTime.makeUnsafe(0),
      }),
    phoneGone: activity.policy.removeRpcClient(...phoneConnection),
    put,
    setRecords,
    turnOn: (includeQuestion = false) =>
      push.set("session", { token: PHONE, on: true, includeQuestion }),
    isWaiting: (threadId: string, requestId: string) =>
      threads.get(threadId)?.pendingRuntimeRequest?.open?.some(({ id }) => id === requestId) ===
      true,
    /** A thread changes in a way that may end what it asked. */
    change: (next: OrchestrationV2ThreadShell, type = "runtime-request.updated") => {
      put(next);
      return Queue.offer(events, {
        type,
        threadId: next.id,
        payload: { status: "resolved", kind: "user_input", tags: next.tags },
      } as unknown as OrchestrationV2DomainEvent);
    },
    ask: (...all: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      put(...all);
      return Effect.forEach(all, ({ id }) =>
        Queue.offer(events, {
          type: "runtime-request.updated",
          threadId: id,
          payload: { status: "pending", kind: "user_input" },
        } as unknown as OrchestrationV2DomainEvent),
      ).pipe(Effect.andThen(TestClock.adjust("1 second")));
    },
  };
});

const run = <A, E>(
  test: Effect.Effect<A, E, SqlClient.SqlClient | SecureRandom.SecureRandom | Scope.Scope>,
) =>
  test.pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(SqlitePersistence.layerMemory, PlatformCrypto.layer)),
  );

it.effect("notifies once when something under a lead asks, with no more than the lead's name", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const child = thread("child", { ...under("lead"), ...asking("q1") });
      yield* server.ask(child);
      assert.lengthOf(server.sent, 0);
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(
        server.sent.map((batch) =>
          batch.map(({ to, title, body, data: { deepLink } }) => ({
            to,
            title,
            body,
            data: { deepLink },
          })),
        ),
        [
          [
            {
              to: PHONE,
              title: "Lead lead",
              body: "Needs you",
              data: { deepLink: LEAD_PATH },
            },
          ],
        ],
      );
      assert.notInclude(JSON.stringify(server.sent), "secret plan");

      yield* server.ask(child);
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(server.sent, 1);
      // Neither after a restart, which only sends what the last server did not get to.
      const next = yield* makeServer({ secrets: server.secrets, justStarted: true });
      next.put(child, thread("other", { ...under("lead"), ...asking("q2") }));
      yield* TestClock.adjust("90 seconds");
      assert.lengthOf(next.sent, 1);
    }),
  ),
);

it.effect("joins what comes together and opens the list when several leads wait", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      server.put(lead("second"));
      yield* server.ask(
        thread("a", { ...under("lead"), ...asking("a") }),
        thread("b", { tags: [ledByTag("second")], ...asking("b") }),
      );
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(server.sent, 1);
      assert.deepInclude(server.sent[0]![0], { title: "T3 Code", body: "2 leads need you" });
      assert.strictEqual(server.sent[0]![0]!.data.deepLink, "/needs-you");
    }),
  ),
);

it.effect("stays quiet for ordinary threads and quick answers", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      yield* server.ask(thread("ordinary", asking("q0")));
      const quick = thread("quick", under("lead"));
      yield* server.ask({ ...quick, ...asking("q1") });
      server.put(quick);
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(server.sent, 0);
    }),
  ),
);

it.effect("sends the question only to a phone that wants it", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn(true);
      yield* server.ask(thread("child", { ...under("lead"), ...asking("q1") }));
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(server.sent[0]![0]!.body, "Ship the secret plan?");
    }),
  ),
);

it.effect("stops at once when turned off, revoked, or the app is gone from the phone", () =>
  run(
    Effect.gen(function* () {
      const child = (id: string) => thread(id, { ...under("lead"), ...asking(id) });
      const off = yield* makeServer();
      yield* off.turnOn();
      yield* off.push.set("session", { token: PHONE, on: false, includeQuestion: false });
      yield* off.ask(child("a"));
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(off.sent, 0);

      const gone = yield* makeServer({ error: "DeviceNotRegistered" });
      yield* gone.turnOn();
      yield* gone.ask(child("b"));
      yield* TestClock.adjust("1 minute");
      yield* gone.ask(child("c"));
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(gone.sent, 1);

      const revoked = yield* makeServer();
      yield* revoked.turnOn();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
        VALUES ('session', 'owner', '[]', 'bearer-access-token', '2026', '2027', '2026')
      `;
      yield* revoked.ask(child("d"));
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(revoked.sent, 0);
    }),
  ),
);

it.effect("a test says what is missing, and without the flag nothing turns on", () =>
  run(
    Effect.gen(function* () {
      const test = Effect.fnUntraced(function* (error?: string) {
        const server = yield* makeServer(error === undefined ? {} : { error });
        yield* server.turnOn();
        const fiber = yield* server.push.test(PHONE).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        return yield* Fiber.join(fiber);
      });
      assert.isNull(yield* test());
      assert.strictEqual(yield* test("InvalidCredentials"), "apple-key");
      const plain = yield* makeServer({ flags: "" });
      assert.strictEqual((yield* Effect.flip(plain.turnOn()))._tag, "LeadPushError");
    }),
  ),
);

type Server = Effect.Success<ReturnType<typeof makeServer>>;

/** A computer with the app open, connected to any number of servers. */
const makeComputer = Effect.fnUntraced(function* (
  deviceId: string,
  options: {
    readonly canShow?: boolean;
    /** It shows them, but the server does not hear of it. */
    readonly isMute?: boolean;
    /** Its system takes longer than the server waits. */
    readonly isSlow?: boolean;
  } = {},
) {
  const { canShow = true, isMute = false } = options;
  const state = { usedAt: yield* Clock.currentTimeMillis, awake: true };
  const shown: Array<LeadNotifyEvent & { readonly type: "show" }> = [];
  const closed: Array<string> = [];
  const onScreen = new Set<string>();
  let asked = 0;
  return {
    shown,
    closed,
    onScreen,
    /** How often it was to show one, also in vain. */
    get asked() {
      return asked;
    },
    use: Effect.map(Clock.currentTimeMillis, (now) => void (state.usedAt = now)),
    /** Asleep, off or out of reach: the server hears nothing, not even a goodbye. */
    vanish: () => void (state.awake = false),
    connect: (server: Server, showing?: ReadonlyArray<string>) =>
      server.push.devices!.connect(deviceId, showing).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (!state.awake) return;
            if (event.type === "close") {
              onScreen.delete(event.id);
              return void closed.push(event.id);
            }
            if (event.type === "show") {
              asked += 1;
              if (options.isSlow) yield* Effect.sleep("8 seconds");
              if (canShow) {
                shown.push(event);
                onScreen.add(event.id);
              }
              if (isMute) return;
            }
            const idleMs = (yield* Clock.currentTimeMillis) - state.usedAt;
            const isShown = event.type === "show" && canShow;
            yield* server.push.devices!.reply({ id: event.id, idleMs, shown: isShown });
            // Like the app, it takes the next one while its system is still busy with this.
          }).pipe(Effect.forkScoped({ startImmediately: true })),
        ),
        Effect.scoped,
        Effect.forkScoped({ startImmediately: true }),
      ),
  };
});
const childAsks = (id: string) => thread(id, { ...under("lead"), ...asking(id) });

it.effect("shows it on the computer in use, and on the phone once when the user leaves", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(
        laptop.shown.map(({ lead: where, leadCount }) => ({ where, leadCount })),
        [
          {
            where: { environmentId: "here", threadId: "lead", title: "Lead lead" } as never,
            leadCount: 1,
          },
        ],
      );
      yield* TestClock.adjust("2 minutes");
      yield* laptop.use;
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(server.sent, 0);
      // Left open and alone, it stays connected.
      yield* TestClock.adjust("80 seconds");
      assert.lengthOf(server.sent, 1);
      assert.deepEqual(laptop.closed, [laptop.shown[0]!.id]);
      yield* laptop.use;
      yield* TestClock.adjust("20 minutes");
      assert.lengthOf(server.sent, 1);
      assert.lengthOf(laptop.shown, 1);
    }),
  ),
);

it.effect("goes to the phone when the computer vanished, before or after showing it", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      laptop.vanish();
      yield* TestClock.adjust("40 seconds");
      assert.lengthOf(server.sent, 0);
      yield* TestClock.adjust("45 seconds");
      assert.lengthOf(server.sent, 1);

      yield* server.ask(childAsks("b"));
      yield* TestClock.adjust("15 seconds");
      assert.lengthOf(server.sent, 2);
      assert.lengthOf(laptop.shown, 1);
    }),
  ),
);

it.effect("an answer before the user leaves ends it everywhere", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      server.put(thread("a", under("lead")));
      yield* TestClock.adjust("20 minutes");
      assert.deepEqual(laptop.closed, [laptop.shown[0]!.id]);
      assert.lengthOf(server.sent, 0);
    }),
  ),
);

it.effect("picks the device used last, phone included, and moves on between computers", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const laptop = yield* makeComputer("laptop");
      const desktop = yield* makeComputer("desktop");
      yield* laptop.connect(server);
      yield* desktop.connect(server);
      yield* TestClock.adjust("1 minute");
      yield* laptop.use;
      yield* TestClock.adjust("1 minute");
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(laptop.shown, 1);
      assert.lengthOf(desktop.shown, 0);

      yield* TestClock.adjust("90 seconds");
      yield* desktop.use;
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(desktop.shown, 1);
      assert.lengthOf(server.sent, 0);

      const now = yield* Clock.currentTimeMillis;
      server.clients.push({
        clientKind: "mobile",
        visible: true,
        focused: true,
        updatedAt: DateTime.makeUnsafe(now),
        expiresAt: DateTime.makeUnsafe(now + 120_000),
      } as unknown as ClientActivityLease);
      yield* server.ask(childAsks("b"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(server.sent, 1);
      yield* desktop.use;
      yield* server.ask(childAsks("c"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(server.sent, 1);
      assert.lengthOf(desktop.shown, 2);
    }),
  ),
);

it.effect(
  "whichever of phone and computer was used last gets it, also once the phone is locked",
  () =>
    run(
      Effect.gen(function* () {
        const server = yield* makeServer();
        yield* server.turnOn();
        const desktop = yield* makeComputer("desktop");
        yield* desktop.connect(server);

        // From the computer to the phone, which is then locked and loses its connection.
        yield* desktop.use;
        yield* TestClock.adjust("20 seconds");
        yield* server.phone(true);
        yield* TestClock.adjust("40 seconds");
        yield* server.phone(false);
        yield* server.phoneGone;
        yield* TestClock.adjust("30 seconds");
        yield* server.ask(childAsks("a"));
        yield* TestClock.adjust("10 seconds");
        assert.lengthOf(desktop.shown, 0);
        assert.lengthOf(server.sent, 1);

        // Back at the computer. An app that only wakes in the background takes nothing from it.
        yield* desktop.use;
        yield* TestClock.adjust("10 seconds");
        yield* server.phone(false);
        yield* server.ask(childAsks("b"));
        yield* TestClock.adjust("10 seconds");
        assert.lengthOf(desktop.shown, 1);
        assert.lengthOf(server.sent, 1);

        // It left the screen long ago, and only now gets to say so.
        yield* server.phone(true);
        yield* TestClock.adjust("35 minutes");
        yield* desktop.use;
        yield* TestClock.adjust("10 seconds");
        yield* server.phone(false);
        yield* server.ask(childAsks("c"));
        yield* TestClock.adjust("10 seconds");
        assert.lengthOf(desktop.shown, 2);
      }),
    ),
);

it.effect("what a computer shows follows the user to another one, once, and to the phone", () =>
  run(
    Effect.gen(function* () {
      // With a phone and without.
      for (const hasPhone of [true, false]) {
        const server = yield* makeServer();
        if (hasPhone) yield* server.turnOn();
        const desktop = yield* makeComputer("desktop");
        yield* desktop.connect(server);
        const laptop = yield* makeComputer("laptop");
        yield* laptop.connect(server);
        yield* TestClock.adjust("20 seconds");
        yield* desktop.use;
        yield* server.ask(childAsks("a"));
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual([desktop.shown.length, laptop.shown.length], [1, 0]);

        // A touch of the other one, often enough for the server to look during one.
        for (let glance = 0; glance < 5; glance += 1) {
          yield* TestClock.adjust("20 seconds");
          yield* laptop.use;
          yield* TestClock.adjust("4 seconds");
          yield* desktop.use;
          yield* TestClock.adjust("10 seconds");
        }
        assert.deepEqual([desktop.shown.length, laptop.shown.length], [1, 0]);

        // At both by turns for three minutes.
        for (let turn = 0; turn < 3; turn += 1) {
          yield* laptop.use;
          yield* TestClock.adjust("20 seconds");
          yield* laptop.use;
          yield* TestClock.adjust("20 seconds");
          yield* desktop.use;
          yield* TestClock.adjust("20 seconds");
        }
        assert.deepEqual([desktop.shown.length, laptop.shown.length], [1, 1]);
        assert.deepEqual(desktop.closed.slice(0, 1), [desktop.shown[0]!.id]);
        assert.notInclude(laptop.closed, laptop.shown[0]!.id);
        assert.lengthOf(server.sent, 0);

        yield* server.phone(true);
        yield* TestClock.adjust("30 seconds");
        assert.lengthOf(server.sent, hasPhone ? 1 : 0);
        assert.strictEqual(laptop.closed.includes(laptop.shown[0]!.id), hasPhone);
      }
    }),
  ),
);

it.effect(
  "it stays for a glance at the phone, one that lies there, and where nobody else can",
  () =>
    run(
      Effect.gen(function* () {
        const server = yield* makeServer();
        yield* server.turnOn();
        const desktop = yield* makeComputer("desktop");
        yield* desktop.connect(server);
        const blocked = yield* makeComputer("blocked", { canShow: false });
        yield* blocked.connect(server);
        yield* server.phone(true);
        yield* TestClock.adjust("40 seconds");
        yield* desktop.use;
        yield* server.ask(childAsks("a"));
        yield* TestClock.adjust("10 seconds");
        assert.lengthOf(desktop.shown, 1);

        // The app stays open on a phone nobody touches, and once it has to connect again.
        yield* server.phone(true);
        yield* TestClock.adjust("20 seconds");
        yield* server.phoneGone;
        yield* server.phone(true);
        yield* TestClock.adjust("20 seconds");
        // Often enough for the server to look during one, also after reading at the computer.
        for (const before of ["1 second", "20 seconds"] as const) {
          for (let glance = 0; glance < 5; glance += 1) {
            yield* desktop.use;
            yield* TestClock.adjust(before);
            yield* server.phone(false);
            yield* server.phone(true);
            yield* TestClock.adjust("4 seconds");
            yield* desktop.use;
            yield* TestClock.adjust("6 seconds");
          }
        }
        yield* desktop.use;
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(server.sent, 0);

        yield* blocked.use;
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(blocked.asked, 1);
        assert.lengthOf(desktop.shown, 1);
        assert.notInclude(desktop.closed, desktop.shown[0]!.id);
        assert.lengthOf(server.sent, 0);
      }),
    ),
);

it.effect("what the push service refuses comes back to the computer and stays there", () =>
  run(
    Effect.gen(function* () {
      for (const options of [{ error: "InvalidCredentials" }, { isOffline: () => true }]) {
        const server = yield* makeServer(options);
        yield* server.turnOn();
        const desktop = yield* makeComputer("desktop");
        yield* desktop.connect(server);
        yield* TestClock.adjust("10 seconds");
        yield* desktop.use;
        yield* server.ask(childAsks("a"));
        yield* TestClock.adjust("10 seconds");
        yield* server.phone(true);
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(desktop.closed, [desktop.shown[0]!.id]);
        for (let step = 0; step < 30; step += 1) yield* TestClock.adjust("10 seconds");
        assert.lengthOf(desktop.shown, 2);
        assert.lengthOf(desktop.closed, 1);
      }
    }),
  ),
);

it.effect("what the push service refuses waits for a computer when none is there", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer({ error: "InvalidCredentials" });
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      for (let step = 0; step < 12; step += 1) yield* TestClock.adjust("10 seconds");
      assert.lengthOf(server.sent, 1);
      // One that cannot show it is no reason to lose it, nor to ask that one all the time.
      const blocked = yield* makeComputer("blocked", { canShow: false });
      yield* blocked.connect(server);
      for (let step = 0; step < 16; step += 1) {
        yield* blocked.use;
        yield* TestClock.adjust("10 seconds");
      }
      assert.strictEqual(blocked.asked, 1);
      const desktop = yield* makeComputer("desktop");
      yield* desktop.connect(server);
      yield* TestClock.adjust("20 seconds");
      assert.lengthOf(desktop.shown, 1);
      assert.lengthOf(server.sent, 1);
    }),
  ),
);

it.effect("it is on one computer only, also when the other one's answer is late or lost", () =>
  run(
    Effect.gen(function* () {
      for (const options of [{ isMute: true }, { isSlow: true }]) {
        const server = yield* makeServer();
        const desktop = yield* makeComputer("desktop");
        yield* desktop.connect(server);
        const other = yield* makeComputer("other", options);
        yield* other.connect(server);
        yield* TestClock.adjust("20 seconds");
        yield* desktop.use;
        yield* server.ask(childAsks("a"));
        yield* TestClock.adjust("20 seconds");
        yield* other.use;
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(other.shown, 1);
        assert.deepEqual([desktop.onScreen.size, other.onScreen.size], [1, 0]);
      }
    }),
  ),
);

it.effect("without a phone it moves on from a computer that was closed, to the only one left", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const desktop = yield* makeComputer("desktop");
      const connection = yield* desktop.connect(server);
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* TestClock.adjust("20 seconds");
      yield* desktop.use;
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(desktop.shown, 1);
      yield* Fiber.interrupt(connection);
      yield* TestClock.adjust("30 seconds");
      yield* laptop.use;
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(laptop.shown, 1);
    }),
  ),
);

it.effect("without a phone it waits for a computer that shows it", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const system = { isSlow: true };
      const desktop = yield* makeComputer("desktop", system);
      const connection = yield* desktop.connect(server);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual([desktop.asked, desktop.onScreen.size], [1, 0]);
      system.isSlow = false;
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(desktop.asked, 1);
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual([desktop.asked, desktop.onScreen.size], [2, 1]);
      server.put(thread("a", under("lead")));
      yield* Fiber.interrupt(connection);

      // Asked with nobody there. One is answered by the time a computer connects.
      yield* server.ask(childAsks("b"), childAsks("c"));
      yield* TestClock.adjust("1 minute");
      server.put(thread("b", under("lead")));
      // To a phone that is only now set up, it is no news.
      yield* server.turnOn();
      yield* TestClock.adjust("1 minute");
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(
        laptop.shown.map(({ asked }) => asked?.threadId as string | undefined),
        ["c"],
      );
      assert.lengthOf(server.sent, 0);
    }),
  ),
);

it.effect("the computer gets what turns out to have reached no phone", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer({ error: "DeviceNotRegistered" });
      yield* server.turnOn();
      const desktop = yield* makeComputer("desktop");
      yield* desktop.connect(server);
      yield* TestClock.adjust("10 seconds");
      yield* server.phone(true);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual([desktop.shown.length, server.sent.length], [0, 1]);
      // Apple's answer comes half a minute later.
      yield* TestClock.adjust("30 seconds");
      yield* TestClock.adjust("1 second");
      assert.deepEqual([desktop.shown.length, server.sent.length], [1, 1]);
    }),
  ),
);

it.effect("each server asks the same computer, whichever one is used there", () =>
  run(
    Effect.gen(function* () {
      const servers = [yield* makeServer(), yield* makeServer()];
      const laptop = yield* makeComputer("laptop");
      for (const server of servers) {
        yield* server.turnOn();
        yield* laptop.connect(server);
        yield* server.ask(childAsks("a"));
      }
      yield* TestClock.adjust("15 seconds");
      assert.lengthOf(laptop.shown, 2);
      yield* TestClock.adjust("4 minutes");
      for (const server of servers) assert.lengthOf(server.sent, 1);
    }),
  ),
);

it.effect("a computer that cannot show it leaves it to the phone, and counts without one", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const blocked = yield* makeComputer("blocked", { canShow: false });
      yield* blocked.connect(server);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(server.sent, 1);

      const phoneless = yield* makeServer();
      const idle = yield* makeComputer("idle");
      yield* idle.connect(phoneless);
      yield* TestClock.adjust("1 hour");
      yield* phoneless.ask(childAsks("b"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(idle.shown, 1);
    }),
  ),
);

it.effect("a restart neither repeats nor loses what a computer shows", () =>
  run(
    Effect.gen(function* () {
      const first = yield* makeServer();
      yield* first.turnOn();
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(first);
      yield* first.ask(childAsks("a"), childAsks("b"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(laptop.shown, 1);
      const saved = new Map(first.secrets);

      const back = yield* makeServer({ secrets: new Map(saved), justStarted: true });
      back.put(childAsks("a"), childAsks("b"));
      yield* TestClock.adjust("30 seconds");
      yield* laptop.connect(back);
      yield* laptop.use;
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(back.sent, 0);
      assert.lengthOf(laptop.shown, 1);
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(back.sent, 1);

      // The laptop never came back, and one was answered while the server was down.
      const alone = yield* makeServer({ secrets: new Map(saved), justStarted: true });
      alone.put(childAsks("b"));
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(
        alone.sent.map((batch) => batch.map(({ body }) => body)),
        [["Needs you"]],
      );
    }),
  ),
);

it.effect("the first start with this feature does not bring up what waited before", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer({ justStarted: true });
      server.put(childAsks("old"));
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* TestClock.adjust("2 minutes");
      yield* server.ask(childAsks("new"));
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(laptop.shown, 1);
    }),
  ),
);

const asksText = (id: string, text: string, ...more: ReadonlyArray<readonly [string, string]>) => {
  const all = [[id, text] as const, ...more];
  return {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(id),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(0),
      open: all.map(([key, question]) => ({
        id: key,
        kind: "user_input",
        questions: [{ id: "answer", options: [], question }],
      })),
    },
  } as unknown as Partial<OrchestrationV2ThreadShell>;
};

it.effect("a computer shows the question in one line, a phone that wants it all of it", () =>
  run(
    Effect.gen(function* () {
      const inApp = "\n\nOpen it to read all of it and answer.";
      const code = "Did this **work**?\n\n```powershell\nGet-Service `t3`\n```";
      const long = "Should the release wait for the new icons, ".repeat(8);
      const cases = [
        [{ ...lead("own"), ...asksText("q", "Ship it?") }, "Lead own", "Ship it?", "Ship it?"],
        [
          thread("child", { ...under("lead"), ...asksText("q", code) }),
          "Lead lead",
          "Did this work? Get-Service t3",
          `Did this work? Get-Service t3${inApp}`,
        ],
        [
          thread("child", { ...under("lead"), ...asksText("q", long) }),
          "Lead lead",
          "Should the release wait for the new icons, Should the release wait for the new icons, Should the release wait for the new icons, Should the release wait for…",
          `Cut off below? Open it to read on.\n${long.trim()}`,
        ],
        [
          thread("child", { ...under("lead"), ...asksText("q", "漢".repeat(300)) }),
          "Lead lead",
          `${"漢".repeat(159)}…`,
          `Cut off below? Open it to read on.\n${"漢".repeat(300)}`,
        ],
      ] as const;
      for (const [asker, title, text, whole] of cases) {
        const atComputer = yield* makeServer();
        const laptop = yield* makeComputer("laptop");
        yield* laptop.connect(atComputer);
        yield* atComputer.ask(asker);
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(
          laptop.shown.map((notice) => [notice.lead?.title, notice.question]),
          [[title, text]],
        );
        const away = yield* makeServer();
        yield* away.turnOn(true);
        yield* away.ask(asker);
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(
          away.sent.map((batch) => batch.map((sent) => [sent.title, sent.body])),
          [[[title, whole]]],
        );
      }
    }),
  ),
);

it.effect("names the new question, and none when several come together or it is an approval", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      const texts = () => laptop.shown.map(({ question }) => question);
      yield* server.ask(thread("child", { ...under("lead"), ...asksText("a", "First?") }));
      yield* TestClock.adjust("10 seconds");
      yield* server.ask(
        thread("child", { ...under("lead"), ...asksText("a", "First?", ["b", "Second?"]) }),
      );
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(texts(), ["First?", "Second?"]);

      yield* server.ask(
        thread("one", { ...under("lead"), ...asksText("c", "Third?") }),
        thread("two", { ...under("lead"), ...asksText("d", "Fourth?") }),
      );
      yield* TestClock.adjust("20 seconds");
      const approval = asksText("e", "").pendingRuntimeRequest!;
      yield* server.ask(
        thread("three", {
          ...under("lead"),
          pendingRuntimeRequest: { ...approval, kind: "command", open: undefined } as never,
        }),
      );
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(texts(), ["First?", "Second?", null, null]);
      // What a click leads to.
      assert.deepEqual(
        laptop.shown.map(({ asked }) => asked && [asked.threadId, asked.requestId]),
        [["child", "a"], ["child", "b"], null, ["three", "e"]] as never,
      );
    }),
  ),
);

/** What reaches the phone, as text or as the ids it takes off. */
const onPhone = (server: Server) =>
  server.sent.map(([first]) => first!.data.leadHandled ?? `${first!.title}: ${first!.body}`);
const quietUnder = (id: string) => thread(id, under("lead"));

it.effect("what is handled anywhere goes off the phone, without a word", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const endings = [
        ["answered", quietUnder("answered"), undefined],
        [
          "settled",
          { ...quietUnder("settled"), settledOverride: "settled" as const },
          "thread.settled",
        ],
        [
          "deleted",
          { ...childAsks("deleted"), deletedAt: DateTime.makeUnsafe(1) },
          "thread.deleted",
        ],
        ["taken out", thread("taken out", asking("taken out")), "thread.tags-updated"],
      ] as const;
      for (const [id, ending, event] of endings) {
        server.sent.length = 0;
        yield* server.ask(childAsks(id));
        yield* TestClock.adjust("1 minute");
        const shown = server.sent[0]![0]!;
        assert.strictEqual(shown.collapseId, shown.data.leadNotify!.id);
        yield* server.change(ending, event);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(server.sent.slice(1), [
          [
            {
              to: PHONE,
              contentAvailable: true,
              priority: "normal",
              ttl: 86_400,
              data: { leadHandled: [shown.collapseId!] },
            },
          ],
        ] as never);
        yield* TestClock.adjust("1 hour");
        assert.lengthOf(server.sent, 2);
      }
    }),
  ),
);

it.effect("one of two leaves the other, and the text follows without a sound", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      const laptop = yield* makeComputer("laptop");
      server.put(lead("second"));
      const second = thread("b", { tags: [ledByTag("second")], ...asking("b") });
      yield* server.ask(childAsks("a"), second);
      yield* TestClock.adjust("1 minute");
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(onPhone(server), ["T3 Code: 2 leads need you", "Lead second: Needs you"]);
      const [first, correction] = server.sent.map(([one]) => one!);
      assert.strictEqual(correction!.collapseId, first!.collapseId);
      assert.strictEqual(correction!.interruptionLevel, "passive");
      assert.isUndefined(correction!.sound);
      yield* server.change(thread("b", { tags: [ledByTag("second")] }));
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(onPhone(server).slice(2), [[first!.collapseId!]]);

      yield* laptop.use;
      yield* laptop.connect(server, []);
      const third = thread("d", { tags: [ledByTag("second")], ...asking("d") });
      yield* server.ask(childAsks("c"), third);
      yield* TestClock.adjust("10 seconds");
      yield* server.change(quietUnder("c"));
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(
        laptop.shown.map(({ leadCount, lead: about, quiet }) => [leadCount, about?.title, quiet]),
        [
          [2, undefined, undefined],
          [1, "Lead second", true],
        ],
      );
      assert.strictEqual(laptop.shown[1]!.id, laptop.shown[0]!.id);
      assert.deepEqual(laptop.closed, []);
    }),
  ),
);

it.effect("a computer closes it at once, also when the answer came from the phone", () =>
  run(
    Effect.gen(function* () {
      for (const withPhone of [true, false]) {
        const server = yield* makeServer();
        if (withPhone) yield* server.turnOn();
        const laptop = yield* makeComputer("laptop");
        yield* laptop.connect(server, []);
        yield* server.ask(childAsks("a"), childAsks("b"));
        yield* TestClock.adjust("10 seconds");
        // One of two under the same lead: it still needs the user.
        yield* server.change(quietUnder("a"));
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual(laptop.closed, []);
        yield* server.change(quietUnder("b"));
        yield* TestClock.adjust("1 second");
        assert.deepEqual(laptop.closed, [laptop.shown[0]!.id]);
        assert.lengthOf(laptop.shown, 1);
        yield* TestClock.adjust("1 hour");
        assert.lengthOf(server.sent, 0);
      }
    }),
  ),
);

it.effect("an answer that overtakes the notification keeps it off the phone", () =>
  run(
    Effect.gen(function* () {
      let offline = true;
      const server = yield* makeServer({ isOffline: () => offline });
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      yield* server.change(quietUnder("a"));
      offline = false;
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(onPhone(server), []);

      // Right after it left: taken off, but not before it can have arrived.
      yield* server.ask(childAsks("b"));
      yield* TestClock.adjust("8 seconds");
      assert.lengthOf(server.sent, 1);
      yield* server.change(quietUnder("b"));
      yield* TestClock.adjust("5 seconds");
      assert.lengthOf(server.sent, 1);
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(onPhone(server)[1], [server.sent[0]![0]!.collapseId!]);
    }),
  ),
);

it.effect("what is answered while the computers are asked is shown nowhere anymore", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      // It never answers, which takes the server 3 seconds to find out.
      const asleep = yield* makeComputer("asleep");
      yield* asleep.connect(server);
      asleep.vanish();
      const laptop = yield* makeComputer("laptop");
      yield* laptop.connect(server);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("8 seconds");
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(laptop.shown, []);
      assert.lengthOf(server.sent, 0);

      // Of two, the open one is still shown, and named as the only one.
      server.put(lead("second"));
      yield* laptop.use;
      yield* server.ask(
        childAsks("b"),
        thread("c", { tags: [ledByTag("second")], ...asking("c") }),
      );
      yield* TestClock.adjust("8 seconds");
      yield* server.change(quietUnder("b"));
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(
        laptop.shown.map(({ leadCount, lead: about }) => [leadCount, about?.title]),
        [[1, "Lead second"]],
      );
    }),
  ),
);

it.effect("what left late speaks only of what is still open", () =>
  run(
    Effect.gen(function* () {
      let offline = true;
      const server = yield* makeServer({ isOffline: () => offline });
      yield* server.turnOn();
      server.put(lead("second"));
      yield* server.ask(
        childAsks("a"),
        thread("b", { tags: [ledByTag("second")], ...asking("b") }),
      );
      yield* TestClock.adjust("10 seconds");
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("1 second");
      offline = false;
      yield* TestClock.adjust("1 minute");
      const texts = onPhone(server);
      assert.isNotEmpty(texts);
      assert.isTrue(texts.every((text) => text === "Lead second: Needs you"));
    }),
  ),
);

it.effect("one failed read neither loses a notification nor shows one twice", () =>
  run(
    Effect.gen(function* () {
      const secrets = new Map<string, Uint8Array>();
      const stateOf = () =>
        [...secrets].map(([name, bytes]) => [name, new TextDecoder().decode(bytes)] as const)[0];
      let failures = 0;
      const once = (isNow: boolean) => isNow && (failures += 1) === 1;
      const server = yield* makeServer({
        secrets,
        isUnreadable: () =>
          failures === 0 && once(stateOf()?.[1].includes('"onPhones":[{') === true),
      });
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(failures, 1);
      assert.deepEqual(onPhone(server), ["Lead lead: Needs you"]);

      // Two groups, as the phone refused one of them: it fails after the first one is shown.
      const [name, json] = stateOf()!;
      const waiting = [
        { threadId: "b", keys: ["b"], shown: null, noPhone: true },
        { threadId: "c", keys: ["c"], shown: null },
      ];
      const before = JSON.parse(json);
      secrets.set(
        name,
        new TextEncoder().encode(
          JSON.stringify({ ...before, sent: [...before.sent, "b", "c"], waiting, onPhones: [] }),
        ),
      );
      failures = 0;
      const laptop = yield* makeComputer("laptop");
      const restarted = yield* makeServer({
        secrets,
        justStarted: true,
        isUnreadable: () => failures === 0 && once(laptop.shown.length === 1),
      });
      restarted.put(childAsks("b"), childAsks("c"));
      yield* laptop.connect(restarted);
      for (let turn = 0; turn < 8; turn += 1) {
        yield* laptop.use;
        yield* TestClock.adjust("10 seconds");
      }
      assert.strictEqual(failures, 1);
      assert.lengthOf(laptop.shown, 2);
      assert.deepEqual(laptop.closed, []);
    }),
  ),
);

it.effect("a question that is back by the time it would go off the phone stays there", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("1 minute");
      yield* server.change(
        { ...childAsks("a"), tags: [snoozeTag("a", 30 * 60_000, "once")] },
        "thread.tags-updated",
      );
      yield* TestClock.adjust("1 second");
      yield* server.change(childAsks("a"), "thread.tags-updated");
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(server.sent, 1);
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(server.sent[1]![0]!.data.leadHandled, [server.sent[0]![0]!.collapseId!]);
    }),
  ),
);

it.effect("a long notification goes out without the list of what is over", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("1 minute");
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("1 minute");
      server.sent.length = 0;
      server.put({ ...lead("lead"), title: "é".repeat(1_800) });
      yield* server.ask(childAsks("b"));
      yield* TestClock.adjust("1 minute");
      const [message] = server.sent[0]!;
      assert.isTrue(message!.title!.startsWith("é"));
      assert.isUndefined(message!.data.leadHandled);
      assert.isUndefined(message!.contentAvailable);
    }),
  ),
);

it.effect("the next notification takes off what Apple did not, also after a restart", () =>
  run(
    Effect.gen(function* () {
      const secrets = new Map<string, Uint8Array>();
      const server = yield* makeServer({ secrets });
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("1 minute");
      const first = server.sent[0]![0]!;
      assert.isUndefined(first.contentAvailable);
      assert.isUndefined(first.data.leadHandled);
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("1 minute");

      const restarted = yield* makeServer({ secrets });
      yield* restarted.ask(childAsks("b"));
      yield* TestClock.adjust("1 minute");
      const next = restarted.sent[0]![0]!;
      assert.strictEqual(next.body, "Needs you");
      assert.strictEqual(next.priority, "high");
      assert.isTrue(next.contentAvailable);
      assert.deepEqual(next.data.leadHandled, [first.collapseId!]);

      yield* TestClock.adjust("25 hours");
      restarted.sent.length = 0;
      yield* restarted.ask(childAsks("c"));
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(restarted.sent[0]![0]!.data.leadHandled);
    }),
  ),
);

it.effect("an app that comes back closes what ended meanwhile, and shows again what it lost", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const laptop = yield* makeComputer("laptop");
      const first = yield* laptop.connect(server, []);
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      const { id } = laptop.shown[0]!;
      yield* Fiber.interrupt(first);
      yield* server.change(quietUnder("a"));
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(laptop.closed, []);
      const second = yield* laptop.connect(server, [id]);
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(laptop.closed, [id]);

      yield* server.ask(childAsks("b"));
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.interrupt(second);
      // The app was started again, so nothing on this screen belongs to it.
      const third = yield* laptop.connect(server, []);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(
        laptop.shown.slice(1).map((notice) => [notice.id, notice.quiet]),
        [
          [laptop.shown[1]!.id, undefined],
          [laptop.shown[1]!.id, true],
        ],
      );
      // Only the connection was gone.
      yield* Fiber.interrupt(third);
      yield* laptop.connect(server, [laptop.shown[1]!.id]);
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(laptop.shown, 3);
      assert.deepEqual(laptop.closed, [id]);
    }),
  ),
);

it.effect("a phone hears what is over, also across a restart, and nothing else", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn();
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("1 minute");
      // Asked by a thread that a lead on another machine started.
      const linked = {
        ...thread("linked", asking("linked")),
        delegatedFrom: { environmentId: "there", threadId: "far lead", title: "Far" },
      } as unknown as OrchestrationV2ThreadShell;
      noteLinkedSender({ environmentId: "there", threadId: "far lead" }, "1");
      yield* server.ask(linked);
      yield* TestClock.adjust("1 minute");
      const ids = server.sent.map(([one]) => one!.collapseId!);
      assert.deepEqual(yield* server.push.over(ids), []);
      assert.deepEqual(yield* server.push.over(["unknown"]), ["unknown"]);

      noteLinkedSender({ environmentId: "there", threadId: "far lead" }, "0");
      const next = yield* makeServer({ secrets: server.secrets, justStarted: true });
      next.put(quietUnder("a"), linked);
      assert.deepEqual(yield* next.push.over(ids), [ids[0]]);
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(onPhone(next), [[ids[0]!]]);

      // Switched off, the phone hears nothing more.
      yield* next.push.set("session", { token: PHONE, on: false, includeQuestion: false });
      yield* next.change({ ...linked, pendingRuntimeRequest: null });
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(next.sent, 1);
      assert.deepEqual(yield* next.push.over(ids), ids);
    }),
  ),
);

class ServerIsDown extends Schema.TaggedError<ServerIsDown>()("ServerIsDown", {}) {}
const option = (label: string, description = label) => ({ label, description });
const asksCard = (id: string, over: Partial<OrchestrationV2UserInputQuestion> = {}) =>
  ({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(id),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(0),
      open: [
        {
          id,
          kind: "user_input",
          questions: [
            {
              id: "answer",
              header: "Question",
              question: "Which **color**?\n\n- It is on every page",
              options: [option("Blue", "Recommended. Calm"), option("Red")],
              ...over,
            },
          ],
        },
      ],
    },
  }) as unknown as Partial<OrchestrationV2ThreadShell>;

/** A phone that signs what it sends, and the engine that takes each command once. */
const makeAnswering = Effect.fnUntraced(function* (server: Server) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT OR IGNORE INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
    VALUES ('session', 'owner', '["orchestration:operate"]', 'bearer-access-token', '1970', '1999')
  `;
  const input = { token: PHONE, on: true, includeQuestion: true, answers: true };
  const { phoneId, key } = (yield* server.push.set("session", input)).answers!;
  const taken = new Map<string, unknown>();
  const refused = new Set<string>();
  const state = { isDown: false, isDisabled: false, failsAfter: false };
  const sign = (text: string) =>
    NodeCrypto.createHmac("sha256", Buffer.from(key, "base64")).update(text).digest("hex");
  const give = Effect.fnUntraced(function* (
    asker: OrchestrationV2ThreadShell,
    answer: { readonly choice: number } | { readonly text: string },
    over: { readonly requestId?: string; readonly signature?: string } = {},
  ) {
    const requestId = over.requestId ?? asker.pendingRuntimeRequest!.id;
    const body = JSON.stringify({ threadId: asker.id, requestId, answer });
    const signature = over.signature ?? sign(body);
    const result = yield* server.push.answer({ phoneId, signature, body }, (_session, command) =>
      Effect.gen(function* () {
        assert.strictEqual(command.type, "runtime-request.respond");
        if (command.type !== "runtime-request.respond") return;
        if (state.isDown) return yield* new ServerIsDown();
        const { commandId, type: commandType } = command;
        if (taken.has(commandId)) return;
        // Like the engine, which keeps the first refusal of a command.
        if (refused.has(commandId)) {
          return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
            commandId,
            commandType,
            detail: "refused before",
          });
        }
        const failed = new Orchestrator.OrchestratorDispatchError({ commandId, commandType });
        if (state.isDisabled || !server.isWaiting(command.threadId, command.requestId)) {
          refused.add(commandId);
          return yield* failed;
        }
        taken.set(commandId, command.answers);
        yield* server.change(quietUnder(command.threadId));
        if (state.failsAfter) return yield* failed;
      }),
    );
    if (result !== null) {
      assert.strictEqual(result.proof, sign(`${signature}:${result.outcome}`));
    }
    return result?.outcome ?? null;
  });
  return { give, taken, state, phoneId, key };
});

it.effect("shows the whole question with its options, and buttons only for what fits", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* makeAnswering(server);
      const five = ["A", "B", "C", "D", "E"].map((label) => option(label));
      const wordy = [
        option("Keep everything exactly as it is now"),
        option("Switch to the other one and move the old data"),
        option("Later"),
      ];
      const cases = [
        ["two", {}, "lead-answer-2"],
        ["none", { options: [] }, "lead-answer-0"],
        ["five", { options: five }, "lead-answer-3"],
        ["several", { multiSelect: true }, "lead-answer-0"],
        ["code", { question: "Run it?\n\n```\nrm -r build\n```" }, undefined],
        ["huge", { question: "word ".repeat(900) }, undefined],
        ["fixed", { allowCustomAnswer: false }, undefined],
        [
          "wordy",
          { question: `${"Some context. ".repeat(30)}Which one?`, options: wordy },
          "lead-answer-3",
        ],
      ] as const;
      const bodies: Record<string, string> = {};
      const subtitles: Record<string, string | undefined> = {};
      for (const [id, over, category] of cases) {
        server.sent.length = 0;
        yield* server.ask(thread(id, { ...under("lead"), ...asksCard(`q-${id}`, over) }));
        yield* TestClock.adjust("10 seconds");
        const [notice] = server.sent[0]!;
        assert.strictEqual(notice!.categoryId, category, id);
        assert.deepEqual(
          notice!.data.leadAnswer,
          category === undefined ? undefined : { threadId: id, requestId: `q-${id}` },
        );
        assert.isBelow(Buffer.byteLength(JSON.stringify(notice)), 4_096);
        bodies[id] = notice!.body;
        subtitles[id] = notice!.subtitle;
      }
      assert.strictEqual(
        bodies.two,
        "1 Blue · 2 Red\n\n• It is on every page\n\n1. Blue – Recommended. Calm\n2. Red",
      );
      assert.strictEqual(subtitles.two, "Which color?");
      assert.isTrue(
        bodies.five!.startsWith("1 A · 2 B · 3 C · 4 D · 5 E\nOpen it to pick 4 to 5."),
      );
      assert.isTrue(bodies.several!.startsWith("1 Blue · 2 Red\nOpen it to pick from these."));
      // Two lines are all a banner shows, so no option may fall behind them.
      const [first, hint] = bodies.wordy!.split("\n");
      assert.match(first!, /^1 Keep every.*… · 2 Switch to.*… · 3 Later$/);
      assert.isAtMost(first!.length, 76);
      assert.strictEqual(hint, "Cut off below? Open it to read on.");
      assert.strictEqual(subtitles.wordy, "Which one?");
      assert.include(bodies.wordy!, "2. Switch to the other one and move the old data");
      for (const id of ["code", "huge", "fixed"]) {
        assert.isTrue(bodies[id]!.startsWith("1 Blue · 2 Red\nOpen it to read all of it"), id);
      }
      assert.include(bodies.code!, "Open it to read all of it and answer.");

      // The question stays off the phone, so there is nothing to answer there.
      const input = { token: PHONE, on: true, includeQuestion: false, answers: true };
      yield* server.push.set("session", input);
      server.sent.length = 0;
      yield* server.ask(thread("secret", { ...under("lead"), ...asksCard("q-secret") }));
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(server.sent[0]![0]!.body, "Needs you");
      assert.isUndefined(server.sent[0]![0]!.subtitle);
      assert.isUndefined(server.sent[0]![0]!.categoryId);
      assert.notInclude(JSON.stringify(server.sent), "q-secret");
    }),
  ),
);

it.effect("takes an answer from the notification once, however often it arrives", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const { give, taken, state } = yield* makeAnswering(server);
      const picked = thread("picked", { ...under("lead"), ...asksCard("q-picked") });
      const typed = thread("typed", { ...under("lead"), ...asksCard("q-typed") });
      yield* server.ask(picked);
      yield* TestClock.adjust("10 seconds");
      yield* server.ask(typed);
      yield* TestClock.adjust("10 seconds");

      state.isDown = true;
      assert.strictEqual((yield* Effect.exit(give(picked, { choice: 1 })))._tag, "Failure");
      state.isDown = false;
      for (let times = 0; times < 3; times += 1) {
        assert.strictEqual(yield* give(picked, { choice: 1 }), "accepted");
      }
      assert.strictEqual(yield* give(picked, { choice: 2 }), "over");
      assert.strictEqual(yield* give(typed, { text: "  Green \n" }), "accepted");
      assert.deepEqual([...taken.values()], [{ answer: "Blue" }, { answer: "Green" }]);
      // Like any other answer, it takes the notification off the phone.
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(
        server.sent.flatMap(([one]) => one!.data.leadHandled ?? []),
        2,
      );
    }),
  ),
);

it.effect("only an answer that ends a question counts as use of the phone", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const { give, state } = yield* makeAnswering(server);
      const child = thread("child", { ...under("lead"), ...asksCard("q-child") });
      yield* server.ask(child);
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(server.sent, 1);
      const desktop = yield* makeComputer("desktop");
      yield* desktop.connect(server);
      // Without the silent ones that take a question off the phone.
      const onEach = () => [
        desktop.shown.length,
        server.sent.filter(([one]) => one?.title !== undefined).length,
      ];

      state.isDisabled = true;
      yield* desktop.use;
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* give(child, { choice: 1 }), "refused");
      yield* server.ask(childAsks("a"));
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(onEach(), [1, 1]);
      yield* server.change(quietUnder("a"));

      state.isDisabled = false;
      assert.strictEqual(yield* give(child, { choice: 1 }), "accepted");
      yield* server.ask(childAsks("b"));
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(onEach(), [1, 2]);

      yield* desktop.use;
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* give(child, { choice: 1 }), "accepted");
      yield* server.ask(childAsks("c"));
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(onEach(), [2, 2]);
    }),
  ),
);

it.effect("takes an answer it refused before, and knows its own when storing it ended badly", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const { give, taken, state } = yield* makeAnswering(server);
      const child = thread("child", { ...under("lead"), ...asksCard("q-child") });
      yield* server.ask(child);
      yield* TestClock.adjust("10 seconds");
      state.isDisabled = true;
      assert.strictEqual(yield* give(child, { choice: 1 }), "refused");
      assert.strictEqual(yield* give(child, { choice: 1 }), "refused");
      state.isDisabled = false;
      state.failsAfter = true;
      assert.strictEqual(yield* give(child, { choice: 1 }), "accepted");
      assert.strictEqual(yield* give(child, { choice: 1 }), "accepted");
      assert.strictEqual(yield* give(child, { choice: 2 }), "over");
      assert.deepEqual([...taken.values()], [{ answer: "Blue" }]);
    }),
  ),
);

it.effect(
  "a phone answers only what it got buttons for, and gets none once its session ended",
  () =>
    run(
      Effect.gen(function* () {
        const server = yield* makeServer();
        const before = thread("before", { ...under("lead"), ...asksCard("q-before") });
        yield* server.ask(before);
        const { give, taken } = yield* makeAnswering(server);
        yield* TestClock.adjust("10 seconds");
        assert.lengthOf(server.sent, 0);
        assert.strictEqual(yield* give(before, { choice: 1 }), "refused");

        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE auth_sessions SET expires_at = '1970' WHERE session_id = 'session'`;
        const later = thread("later", { ...under("lead"), ...asksCard("q-later") });
        yield* server.ask(later);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(server.sent[0]![0]!.subtitle, "Which color?");
        assert.isUndefined(server.sent[0]![0]!.categoryId);
        yield* sql`UPDATE auth_sessions SET expires_at = '1999' WHERE session_id = 'session'`;
        assert.strictEqual(yield* give(later, { choice: 1 }), "refused");
        assert.strictEqual(taken.size, 0);
      }),
    ),
);

it.effect("answers nothing but the question it was for, and only for this phone", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      const { give, taken, phoneId, key } = yield* makeAnswering(server);
      const child = thread("child", { ...under("lead"), ...asksCard("old") });
      yield* server.ask(child);
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(yield* give(child, { choice: 3 }), "refused");
      assert.strictEqual(yield* give(child, { text: " " }), "refused");
      assert.isNull(yield* give(child, { choice: 1 }, { signature: "0".repeat(64) }));
      // Asked since, but never announced to a phone.
      server.put(thread("quiet", asksCard("unannounced")));
      const quiet = thread("quiet", asksCard("unannounced"));
      assert.strictEqual(yield* give(quiet, { choice: 1 }), "refused");
      // Another question took its place in the same thread.
      server.put(thread("child", { ...under("lead"), ...asksCard("new") }));
      assert.strictEqual(yield* give(child, { choice: 1 }), "over");

      // The key outlives neither the switch nor the session.
      const input = { token: PHONE, includeQuestion: true, answers: true };
      const again = yield* server.push.set("session", { ...input, on: true });
      assert.deepEqual(again.answers, { phoneId, key });
      const signedIn = yield* server.push.set("other session", { ...input, on: true });
      assert.notStrictEqual(signedIn.answers!.key, key);
      assert.isNull(yield* give(child, { choice: 1 }));
      const back = yield* makeAnswering(server);
      server.put(child);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE auth_sessions SET revoked_at = '1970' WHERE session_id = 'session'`;
      assert.isNull(yield* back.give(child, { choice: 1 }));
      yield* sql`UPDATE auth_sessions SET revoked_at = NULL WHERE session_id = 'session'`;
      yield* server.push.set("session", { ...input, on: false });
      assert.isNull(yield* back.give(child, { choice: 1 }));
      assert.strictEqual(taken.size + back.taken.size, 0);
    }),
  ),
);

it.effect(
  "only the notified phone can read the full watch question and choose a later option",
  () =>
    run(
      Effect.gen(function* () {
        const server = yield* makeServer();
        const { phoneId, key } = yield* makeAnswering(server);
        const question = "More detail. ".repeat(250);
        const options = ["A", "B", "C", "D", "E"].map((label) => option(label));
        const asker = thread("watch", {
          ...under("lead"),
          ...asksCard("watch-request", { question, options }),
        });
        yield* server.ask(asker);
        yield* TestClock.adjust("10 seconds");
        const notice = server.sent[0]![0]!;
        assert.isUndefined(notice.categoryId);
        const watch = notice.data.leadWatch;
        assert.isString(watch);
        const secret = Buffer.from(key, "base64");
        const commands = new Map<string, unknown>();
        const send = Effect.fnUntraced(function* (
          ref: string,
          answer?: { choice: number } | { text: string },
        ) {
          const body = JSON.stringify({ watch: ref, nonce: "lookup", answer });
          const signature = NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");
          const result = yield* server.push.answer(
            { phoneId, signature, body },
            (_session, command) =>
              Effect.sync(() => {
                assert.strictEqual(command.type, "runtime-request.respond");
                if (command.type === "runtime-request.respond") {
                  assert.strictEqual(command.threadId, asker.id);
                  commands.set(command.commandId, command.answers);
                }
              }),
          );
          return { result, signature };
        });
        assert.isNull((yield* send("unannounced")).result);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE auth_sessions SET expires_at = '1970' WHERE session_id = 'session'`;
        assert.isNull((yield* send(watch!)).result);
        assert.isNull((yield* send(watch!, { choice: 1 })).result);
        yield* sql`UPDATE auth_sessions SET expires_at = '2099-01-01' WHERE session_id = 'session'`;
        const { result, signature } = yield* send(watch!);
        assert.strictEqual(result?.outcome, "question");
        const sealed = Buffer.from(result!.sealed!, "base64");
        const decipher = NodeCrypto.createDecipheriv(
          "aes-256-gcm",
          Buffer.from(NodeCrypto.hkdfSync("sha256", secret, "", "t3-watch-question", 32)),
          sealed.subarray(0, 12),
        );
        decipher.setAAD(Buffer.from(signature));
        decipher.setAuthTag(sealed.subarray(-16));
        const content = Buffer.concat([
          decipher.update(sealed.subarray(12, -16)),
          decipher.final(),
        ]).toString();
        assert.deepEqual(JSON.parse(content), {
          question: question.trim(),
          options: options.map(({ label, description }) => ({ label, description })),
        });
        assert.strictEqual((yield* send(watch!, { choice: 6 })).result?.outcome, "refused");
        for (const choice of [5, 5])
          assert.strictEqual((yield* send(watch!, { choice })).result?.outcome, "accepted");
        assert.deepEqual([...commands.values()], [{ answer: "E" }]);
        yield* server.change(quietUnder(asker.id));
        assert.strictEqual((yield* send(watch!)).result?.outcome, "over");

        // A snoozed question is still open: the watch can read and answer it while snoozed,
        // and gets a watch reference again if it comes due later.
        server.sent.length = 0;
        const snoozable = thread("watch", { ...under("lead"), ...asksCard("snooze-request") });
        yield* server.ask(snoozable);
        yield* TestClock.adjust("10 seconds");
        const snoozeRef = server.sent.flat().find((notice) => notice.data.leadWatch)
          ?.data.leadWatch;
        assert.isString(snoozeRef);
        yield* server.change(
          { ...snoozable, tags: [snoozeTag("snooze-request", 30 * 60_000, "once")] },
          "thread.tags-updated",
        );
        yield* TestClock.adjust("20 seconds");
        assert.strictEqual((yield* send(snoozeRef!)).result?.outcome, "question");
        assert.strictEqual(
          (yield* send(snoozeRef!, { text: "My own answer" })).result?.outcome,
          "accepted",
        );
        assert.deepEqual([...commands.values()], [{ answer: "E" }, { answer: "My own answer" }]);

        // A multi-select card gets a watch reference for v2 watch apps, while an older v1 watch
        // lookup (without `full: true`) is refused cleanly and the phone can still reply to it.
        server.sent.length = 0;
        const multi = thread("watch", {
          ...under("lead"),
          ...asksCard("multi-request", { multiSelect: true }),
        });
        yield* server.ask(multi);
        yield* TestClock.adjust("10 seconds");
        const multiRef = server.sent[0]![0]!.data.leadWatch;
        assert.isString(multiRef);
        assert.strictEqual(server.sent[0]![0]!.categoryId, "lead-answer-0");
        assert.strictEqual((yield* send(multiRef!)).result?.outcome, "refused");

        // A fixed-choice card allows picking options on the watch, but refuses custom text.
        server.sent.length = 0;
        const fixed = thread("watch", {
          ...under("lead"),
          ...asksCard("fixed-request", { allowCustomAnswer: false, options }),
        });
        yield* server.ask(fixed);
        yield* TestClock.adjust("10 seconds");
        const fixedRef = server.sent[0]![0]!.data.leadWatch;
        assert.isString(fixedRef);
        assert.notStrictEqual(fixedRef, watch);
        assert.strictEqual((yield* send(fixedRef!, { text: "Custom" })).result?.outcome, "refused");
        assert.strictEqual((yield* send(fixedRef!, { choice: 4 })).result?.outcome, "accepted");
        assert.deepEqual(
          [...commands.values()],
          [{ answer: "E" }, { answer: "My own answer" }, { answer: "D" }],
        );

        // A huge multi-byte question with oversized option descriptions fits inside WatchConnectivity's
        // byte budget without dropping any option, and every trimmed field is visibly cut.
        server.sent.length = 0;
        const hugeQuestion = "漢".repeat(14_000);
        const hugeOptions = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"].map((label) =>
          option(label, "説明".repeat(2_000)),
        );
        yield* server.ask(
          thread("watch", {
            ...under("lead"),
            ...asksCard("huge-watch", { question: hugeQuestion, options: hugeOptions }),
          }),
        );
        yield* TestClock.adjust("10 seconds");
        const hugeRef = server.sent[0]![0]!.data.leadWatch;
        assert.isString(hugeRef);
        const hugeReply = yield* send(hugeRef!);
        assert.strictEqual(hugeReply.result?.outcome, "question");
        const hugeSealed = Buffer.from(hugeReply.result!.sealed!, "base64");
        const hugeDecipher = NodeCrypto.createDecipheriv(
          "aes-256-gcm",
          Buffer.from(NodeCrypto.hkdfSync("sha256", secret, "", "t3-watch-question", 32)),
          hugeSealed.subarray(0, 12),
        );
        hugeDecipher.setAAD(Buffer.from(hugeReply.signature));
        hugeDecipher.setAuthTag(hugeSealed.subarray(-16));
        const hugeJson = Buffer.concat([
          hugeDecipher.update(hugeSealed.subarray(12, -16)),
          hugeDecipher.final(),
        ]).toString("utf8");
        assert.isAtMost(Buffer.byteLength(hugeJson, "utf8"), 48 * 1_024);
        const parsedHuge = JSON.parse(hugeJson) as {
          question: string;
          options: Array<{ label: string; description?: string }>;
        };
        assert.lengthOf(parsedHuge.options, 5);
        assert.isTrue(parsedHuge.question.endsWith("…"));
        assert.isTrue(parsedHuge.options.every((opt) => opt.description?.endsWith("…")));

        // The copy of a thread that moved away keeps its question, which is asked there by now.
        // While the move is still under way, it is open here.
        const moving = thread("watch", {
          ...under("lead"),
          ...asksCard("huge-watch", { options }),
        });
        const handoff = { environmentId: "other", threadId: "watch", label: "Other" };
        yield* server.change({ ...moving, handoff: { ...handoff, state: "departing" } } as never);
        assert.strictEqual((yield* send(hugeRef!)).result?.outcome, "question");
        yield* server.change({ ...moving, handoff: { ...handoff, state: "departed" } } as never);
        for (const answer of [undefined, { choice: 1 }])
          assert.strictEqual((yield* send(hugeRef!, answer)).result?.outcome, "over");

        yield* server.push.set("session", {
          token: PHONE,
          on: true,
          includeQuestion: false,
          answers: true,
        });
        assert.isNull((yield* send(watch!)).result);
      }),
    ),
);

it.effect(
  "delivers the full card to the watch without shortening while keeping the notification short",
  () =>
    run(
      Effect.gen(function* () {
        const server = yield* makeServer();
        const { phoneId, key } = yield* makeAnswering(server);
        const secret = Buffer.from(key, "base64");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE auth_sessions
          SET scopes = '["orchestration:operate","orchestration:read"]', expires_at = '2099-01-01'
          WHERE session_id = 'session'
        `;
        const longProse = Array.from(
          { length: 40 },
          (_, index) =>
            `Section ${index + 1}: compare the rollout constraints, rollback speed, and memory headroom before deciding.`,
        ).join(" ");
        const codeBlock = "const rollout = {\n  retries: 3,\n  keepFullCard: true,\n};";
        const linkUrl = "https://example.invalid/design/rollout-plan";
        const longQuestion = [
          longProse,
          `See [the rollout spec](${linkUrl}), \`mcp__t3-code__send_to_user\`, __init__, and ![architecture diagram](https://example.invalid/diagram.png).`,
          `\`\`\`ts\n${codeBlock}\n\`\`\``,
          "Which migration strategy should we choose?",
        ].join("\n\n");
        const descCodeBlock = "sqlite3 state.db 'PRAGMA integrity_check;'";
        const longOptions = [
          {
            label: "Option One: Phased dual-write cutover with shadow verification",
            description: [
              "Runs both storage writers side by side for forty-eight hours, compares every read checksum against the baseline, keeps automatic fallback ready if latency rises above twenty milliseconds, and preserves every detail without cutting any operator context. ".repeat(
                2,
              ),
              `\`\`\`sh\n${descCodeBlock}\n\`\`\``,
            ].join("\n\n"),
            preview: "Dual-write preview: `mcp__t3-code__send_to_user` stays enabled.",
          },
          {
            label: "Option Two: Scheduled maintenance window with direct schema swap",
            description:
              "Pauses background workers for fifteen minutes during the quiet window, snapshots the SQLite projection, applies the index migration in a single transaction, and validates row counts before reopening traffic. ".repeat(
                2,
              ),
          },
          {
            label: "Option Three: Per-workspace opt-in migration flag",
            description:
              "Enables the new layout for one workspace at a time via configuration, gathers metrics on real traffic patterns, and lets each environment stay on the previous storage format until verified. ".repeat(
                2,
              ),
          },
          {
            label: "Option Four: Keep current storage and defer until next release",
            description:
              "Leaves the database schema untouched for this cycle, records the benchmark baseline in the release checklist, and revisits the migration after the next scheduled server update. ".repeat(
                2,
              ),
          },
        ];
        const multiQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
          {
            id: "strategy",
            header: "Migration",
            question: longQuestion,
            options: longOptions,
          },
          {
            id: "checks",
            header: "Verification",
            question: "Which verification steps should run before opening traffic?",
            multiSelect: true,
            minSelections: 2,
            options: [
              option("Checksum parity", "Compare every migrated row against the source snapshot."),
              option("Latency soak", "Measure p99 query latency under steady synthetic load."),
              option("Rollback drill", "Verify switching back completes under thirty seconds."),
            ],
          },
        ];

        const asker = thread("full-card", {
          ...under("lead"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("full-card-req"),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(10_000),
            open: [
              {
                id: "full-card-req",
                kind: "user_input",
                questions: multiQuestions,
              },
            ],
          },
        } as unknown as Partial<OrchestrationV2ThreadShell>);

        yield* server.ask(asker);
        yield* TestClock.adjust("10 seconds");
        const notice = server.sent[0]![0]!;
        assert.isBelow(Buffer.byteLength(JSON.stringify(notice), "utf8"), 4_096);
        assert.isBelow(notice.body.length, 500);
        const ref = notice.data.leadWatch;
        assert.isString(ref);

        const commands = new Map<string, unknown>();
        const watchCall = Effect.fnUntraced(function* (payload: Record<string, unknown>) {
          const body = JSON.stringify({ watch: ref, nonce: "n1", ...payload });
          const signature = NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");
          const result = yield* server.push.answer(
            { phoneId, signature, body },
            (_session, command) =>
              Effect.sync(() => {
                if (command.type === "runtime-request.respond") {
                  commands.set(command.commandId, command.answers);
                }
              }),
          );
          return { result, signature };
        });
        const decrypt = (sealedB64: string, signature: string, info: string) => {
          const sealed = Buffer.from(sealedB64, "base64");
          const decipher = NodeCrypto.createDecipheriv(
            "aes-256-gcm",
            Buffer.from(NodeCrypto.hkdfSync("sha256", secret, "", info, 32)),
            sealed.subarray(0, 12),
          );
          decipher.setAAD(Buffer.from(signature));
          decipher.setAuthTag(sealed.subarray(-16));
          return JSON.parse(
            Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString(
              "utf8",
            ),
          );
        };

        const { result, signature } = yield* watchCall({ full: true });
        assert.strictEqual(result?.outcome, "question");
        const card = decrypt(result!.sealed!, signature, "t3-watch-question") as {
          version: number;
          hasContext: boolean;
          contextCount: number;
          questions: Array<{
            id: string;
            header?: string;
            question: string;
            blocks: Array<{ kind: string; text: string; language?: string }>;
            imageCount?: number;
            multiSelect?: boolean;
            minSelections?: number;
            options: Array<{
              label: string;
              value: string;
              description?: string;
              descriptionBlocks?: Array<{ kind: string; text: string; language?: string }>;
              preview?: string;
            }>;
          }>;
        };

        assert.strictEqual(card.version, 2);
        assert.isFalse(card.hasContext);
        assert.strictEqual(card.contextCount, 0);
        assert.lengthOf(card.questions, 2);

        const [first, second] = card.questions;
        assert.strictEqual(first!.header, "Migration");
        assert.strictEqual(second!.header, "Verification");
        assert.isFalse(first!.question.endsWith("…"));
        assert.include(first!.question, "Section 1:");
        assert.include(first!.question, "Section 40:");
        assert.include(first!.question, "Which migration strategy should we choose?");
        assert.include(first!.question, linkUrl);
        assert.include(first!.question, "mcp__t3-code__send_to_user");
        assert.include(first!.question, "__init__");
        assert.strictEqual(first!.imageCount, 1);
        assert.isTrue(
          first!.blocks.some(
            (block) => block.kind === "code" && block.language === "ts" && block.text === codeBlock,
          ),
        );
        assert.lengthOf(first!.options, 4);
        assert.strictEqual(
          first!.options[0]!.preview,
          "Dual-write preview: mcp__t3-code__send_to_user stays enabled.",
        );
        assert.isTrue(
          first!.options[0]!.descriptionBlocks?.some(
            (block) =>
              block.kind === "code" && block.language === "sh" && block.text === descCodeBlock,
          ),
        );
        for (let i = 0; i < longOptions.length; i += 1) {
          const expected = longOptions[i]!;
          const actual = first!.options[i]!;
          assert.strictEqual(actual.label, expected.label);
          assert.isDefined(actual.description);
          assert.isFalse(actual.description!.endsWith("…"));
          if (i > 0) assert.strictEqual(actual.description, expected.description.trim());
        }

        assert.isTrue(second!.multiSelect);
        assert.strictEqual(second!.minSelections, 2);
        assert.lengthOf(second!.options, 3);
        assert.isTrue(second!.options.every((opt) => (opt.description?.length ?? 0) > 20));

        // Even a >64 KiB card (which exceeds single-message WatchConnectivity limits) is delivered
        // completely intact without any "…" clipping (the bridge transfers it in chunks).
        server.sent.length = 0;
        const oversizedBody = "Long untruncated detail paragraph. ".repeat(2_200);
        assert.isAbove(Buffer.byteLength(oversizedBody, "utf8"), 65_536);
        const oversizedAsker = thread("oversized-watch", {
          ...under("lead"),
          ...asksCard("oversized-req", {
            question: oversizedBody,
            options: [
              option(
                "Keep full text",
                "Every single word of this description stays intact. ".repeat(80),
              ),
              option("Fallback", "Second option description also stays complete."),
            ],
          }),
        });
        yield* server.ask(oversizedAsker);
        yield* TestClock.adjust("10 seconds");
        const oversizedRef = server.sent[0]![0]!.data.leadWatch!;
        const overBody = JSON.stringify({ watch: oversizedRef, nonce: "n2", full: true });
        const overSig = NodeCrypto.createHmac("sha256", secret).update(overBody).digest("hex");
        const overRes = yield* server.push.answer(
          { phoneId, signature: overSig, body: overBody },
          () => Effect.void,
        );
        assert.strictEqual(overRes?.outcome, "question");
        const overCard = decrypt(overRes!.sealed!, overSig, "t3-watch-question") as typeof card;
        assert.strictEqual(overCard.questions[0]!.question, oversizedBody.trim());
        assert.isFalse(overCard.questions[0]!.question.endsWith("…"));
        assert.strictEqual(
          overCard.questions[0]!.options[0]!.description,
          "Every single word of this description stays intact. ".repeat(80).trim(),
        );

        // Multi-question + multi-select submission enforces minSelections and deduplicates retries.
        assert.strictEqual(
          (yield* watchCall({
            answers: {
              strategy: longOptions[0]!.label,
              checks: ["Checksum parity"],
            },
          })).result?.outcome,
          "refused",
        );
        for (let tries = 0; tries < 2; tries += 1) {
          assert.strictEqual(
            (yield* watchCall({
              answers: {
                strategy: longOptions[1]!.label,
                checks: ["Checksum parity", "Rollback drill"],
              },
            })).result?.outcome,
            "accepted",
          );
        }
        assert.deepEqual(
          [...commands.values()],
          [
            {
              strategy: longOptions[1]!.label,
              checks: ["Checksum parity", "Rollback drill"],
            },
          ],
        );

        // A single optional free-text question can be submitted empty (""), matching phone/web.
        server.sent.length = 0;
        const optionalAsker = thread("optional-free-text", {
          ...under("lead"),
          ...asksCard("opt-req", {
            question: "Any additional release notes?",
            options: [],
            required: false,
          }),
        });
        yield* server.ask(optionalAsker);
        yield* TestClock.adjust("10 seconds");
        const optRef = server.sent[0]![0]!.data.leadWatch!;
        const optBody = JSON.stringify({ watch: optRef, nonce: "n-opt", answers: { answer: "" } });
        const optSig = NodeCrypto.createHmac("sha256", secret).update(optBody).digest("hex");
        const optRes = yield* server.push.answer(
          { phoneId, signature: optSig, body: optBody },
          (_session, command) =>
            Effect.sync(() => {
              if (command.type === "runtime-request.respond") {
                commands.set(command.commandId, command.answers);
              }
            }),
        );
        assert.strictEqual(optRes?.outcome, "accepted");
        assert.deepEqual([...commands.values()].at(-1), { answer: "" });
      }),
    ),
);

it.effect(
  "delivers full visible context messages before a question and never leaks hidden lead notes",
  () =>
    run(
      Effect.gen(function* () {
        const server = yield* makeServer();
        const { phoneId, key } = yield* makeAnswering(server);
        const secret = Buffer.from(key, "base64");
        const sql = yield* SqlClient.SqlClient;
        const makeItem = (ordinal: number, item: Record<string, unknown>) => ({
          id: `turn-item:${ordinal}`,
          threadId: "t",
          runId: `run:${ordinal}`,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          title: null,
          startedAt: DateTime.makeUnsafe(ordinal * 1_000),
          completedAt: DateTime.makeUnsafe(ordinal * 1_000),
          updatedAt: DateTime.makeUnsafe(ordinal * 1_000),
          status: "completed",
          ...item,
        });
        const sendToUser = (ordinal: number, sentMessage: string) =>
          makeItem(ordinal, {
            type: "dynamic_tool",
            toolName: "mcp__t3-code__send_to_user",
            input: null,
            output: { structuredContent: { sentMessage } },
          });
        const userItem = (ordinal: number, text: string, extra: Record<string, unknown> = {}) =>
          makeItem(ordinal, {
            type: "user_message",
            messageId: `msg:${ordinal}`,
            createdBy: "user",
            inputIntent: "turn",
            text,
            attachments: [],
            ...extra,
          });
        const assistantItem = (
          ordinal: number,
          text: string,
          extra: Record<string, unknown> = {},
        ) =>
          makeItem(ordinal, {
            type: "assistant_message",
            messageId: `msg:${ordinal}`,
            text,
            streaming: false,
            ...extra,
          });
        const cardItem = (ordinal: number, requestId: string) =>
          makeItem(ordinal, {
            type: "user_input_request",
            requestId,
            status: "waiting",
            questions: [
              { id: "answer", header: "Question", question: "Proceed?", options: [option("Yes")] },
            ],
          });
        const callWatch = Effect.fnUntraced(function* (
          ref: string,
          payload: Record<string, unknown>,
        ) {
          const body = JSON.stringify({ watch: ref, nonce: "ctx", ...payload });
          const signature = NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");
          const result = yield* server.push.answer({ phoneId, signature, body }, () => Effect.void);
          return { result, signature };
        });
        const decrypt = (sealedB64: string, signature: string, info: string) => {
          const sealed = Buffer.from(sealedB64, "base64");
          const decipher = NodeCrypto.createDecipheriv(
            "aes-256-gcm",
            Buffer.from(NodeCrypto.hkdfSync("sha256", secret, "", info, 32)),
            sealed.subarray(0, 12),
          );
          decipher.setAAD(Buffer.from(signature));
          decipher.setAuthTag(sealed.subarray(-16));
          return JSON.parse(
            Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString(
              "utf8",
            ),
          );
        };

        // 1. Lead with 3 send_to_user messages, system-made user_message items (which must not
        //    appear or reset lastUserIndex), hidden notes/reasoning/tools, AND newer messages
        //    arriving after the card (which must not be included).
        const leadThread = {
          ...lead("lead-ctx"),
          leadSince: DateTime.makeUnsafe(500),
          ...asksCard("lead-ctx-req"),
        } as unknown as OrchestrationV2ThreadShell;
        server.setRecords("lead-ctx", {
          turnItems: [
            userItem(1, "Can you prepare the deployment summary?"),
            makeItem(2, { type: "reasoning", text: "HIDDEN REASONING SECRET", streaming: false }),
            assistantItem(3, "HIDDEN NOTE TO SELF ONE"),
            sendToUser(4, "First visible update from the lead."),
            userItem(5, "Folded card answer", { messageId: "async-answer:earlier-card" }),
            userItem(6, "Idle compaction prompt", { idleCompaction: { reason: "idle" } }),
            userItem(7, "Workflow prompt", { workflowScript: true }),
            userItem(8, "Scheduled prompt", { scheduledTaskId: "task-1" }),
            userItem(9, "Handover prompt", { messageId: "lead-note:1" }),
            userItem(10, "Fresh start prompt", { messageId: "lead-fresh:1" }),
            makeItem(11, { type: "command_execution", input: "HIDDEN COMMAND", output: "SECRET" }),
            sendToUser(
              12,
              "Second visible update with `code` and [docs](https://example.invalid/docs).",
            ),
            assistantItem(13, "HIDDEN NOTE TO SELF TWO"),
            sendToUser(14, "Third visible update right before the card."),
            cardItem(15, "lead-ctx-req"),
            sendToUser(16, "NEWER MESSAGE AFTER THE CARD MUST NOT APPEAR"),
          ],
        });
        yield* server.ask(leadThread);
        yield* TestClock.adjust("10 seconds");
        const leadRef = server.sent[0]![0]!.data.leadWatch!;

        // Without orchestration:read scope, context is withheld (never widens permissions).
        const noReadCard = yield* callWatch(leadRef, { full: true });
        assert.strictEqual(
          (
            decrypt(noReadCard.result!.sealed!, noReadCard.signature, "t3-watch-question") as {
              hasContext: boolean;
            }
          ).hasContext,
          false,
        );
        assert.isNull((yield* callWatch(leadRef, { action: "messages" })).result);

        // Grant orchestration:read (as a signed-in iPhone session has).
        yield* sql`
          UPDATE auth_sessions
          SET scopes = '["orchestration:operate","orchestration:read"]', expires_at = '2099-01-01'
          WHERE session_id = 'session'
        `;
        const leadCardRes = yield* callWatch(leadRef, { full: true });
        const leadCard = decrypt(
          leadCardRes.result!.sealed!,
          leadCardRes.signature,
          "t3-watch-question",
        ) as { hasContext: boolean; contextCount: number };
        assert.isTrue(leadCard.hasContext);
        assert.strictEqual(leadCard.contextCount, 3);

        const leadMsgsRes = yield* callWatch(leadRef, { action: "messages" });
        assert.strictEqual(leadMsgsRes.result?.outcome, "messages");
        const leadMsgs = decrypt(
          leadMsgsRes.result!.sealed!,
          leadMsgsRes.signature,
          "t3-watch-messages",
        ) as {
          messages: Array<{
            role: string;
            text: string;
            blocks: Array<{ kind: string; text: string }>;
          }>;
        };
        assert.deepEqual(
          leadMsgs.messages.map((m) => m.text),
          [
            "Third visible update right before the card.",
            "Second visible update with code and docs (https://example.invalid/docs).",
            "First visible update from the lead.",
          ],
        );
        const joinedLead = JSON.stringify(leadMsgs);
        assert.notInclude(joinedLead, "HIDDEN NOTE");
        assert.notInclude(joinedLead, "HIDDEN REASONING");
        assert.notInclude(joinedLead, "HIDDEN COMMAND");
        assert.notInclude(joinedLead, "Folded card answer");
        assert.notInclude(joinedLead, "Idle compaction");
        assert.notInclude(joinedLead, "Workflow prompt");
        assert.notInclude(joinedLead, "Scheduled prompt");
        assert.notInclude(joinedLead, "Handover prompt");
        assert.notInclude(joinedLead, "Fresh start prompt");
        assert.notInclude(joinedLead, "NEWER MESSAGE AFTER THE CARD");

        // 1b. A lead turn that answered the user with a plain visible reply (no send_to_user)
        //     stays visible via filterLeadRows, including when leadSince is null.
        server.sent.length = 0;
        const plainReplyLead = {
          ...lead("lead-plain-reply"),
          ...asksCard("plain-reply-req"),
        } as unknown as OrchestrationV2ThreadShell;
        server.setRecords("lead-plain-reply", {
          turnItems: [
            userItem(1, "First question", { runId: "run:1" }),
            assistantItem(2, "Plain reply the conversation showed.", { runId: "run:1" }),
            userItem(3, "Follow-up from user", { runId: "run:2" }),
            cardItem(4, "plain-reply-req"),
          ],
        });
        yield* server.ask(plainReplyLead);
        yield* TestClock.adjust("10 seconds");
        const plainRef = server.sent[0]![0]!.data.leadWatch!;
        const plainRes = yield* callWatch(plainRef, { action: "messages" });
        const plainMsgs = decrypt(
          plainRes.result!.sealed!,
          plainRes.signature,
          "t3-watch-messages",
        ) as { messages: Array<{ role: string; text: string }> };
        assert.deepEqual(
          plainMsgs.messages.map(({ role, text }) => ({ role, text })),
          [
            { role: "user", text: "Follow-up from user" },
            { role: "assistant", text: "Plain reply the conversation showed." },
          ],
        );

        // 2. Child thread with a very long (>64 KiB) message whose turn item has textOmitted,
        //    plus a code block and an image attachment, and a delegated prompt from the lead.
        server.sent.length = 0;
        const hugeChildText = `${"Child analysis detail without cutting. ".repeat(1_800)}\n\n\`\`\`sql\nSELECT count(*) FROM jobs;\n\`\`\``;
        assert.isAbove(Buffer.byteLength(hugeChildText, "utf8"), 65_536);
        const childThread = thread("child-ctx", {
          ...under("lead"),
          ...asksCard("child-ctx-req"),
        });
        server.setRecords("child-ctx", {
          messages: [
            {
              id: "msg:2",
              text: hugeChildText,
              attachments: [
                {
                  type: "image",
                  id: "img-1",
                  name: "chart.png",
                  mimeType: "image/png",
                  sizeBytes: 1234,
                },
              ],
            },
          ],
          turnItems: [
            userItem(1, "Internal delegated brief from lead", {
              createdBy: "agent",
              senderThreadId: "lead",
            }),
            makeItem(2, {
              type: "assistant_message",
              messageId: "msg:2",
              text: "",
              textOmitted: true,
              streaming: false,
            }),
            cardItem(3, "child-ctx-req"),
          ],
        });
        yield* server.ask(childThread);
        yield* TestClock.adjust("10 seconds");
        const childRef = server.sent[0]![0]!.data.leadWatch!;
        const childMsgsRes = yield* callWatch(childRef, { action: "messages" });
        const childMsgs = decrypt(
          childMsgsRes.result!.sealed!,
          childMsgsRes.signature,
          "t3-watch-messages",
        ) as {
          messages: Array<{
            role: string;
            text: string;
            imageCount?: number;
            blocks: Array<{ kind: string; text: string; language?: string }>;
          }>;
        };
        assert.lengthOf(childMsgs.messages, 1);
        assert.strictEqual(childMsgs.messages[0]!.role, "assistant");
        assert.strictEqual(childMsgs.messages[0]!.imageCount, 1);
        assert.isFalse(childMsgs.messages[0]!.text.endsWith("…"));
        assert.include(childMsgs.messages[0]!.text, "SELECT count(*) FROM jobs;");
        assert.isAbove(Buffer.byteLength(childMsgs.messages[0]!.text, "utf8"), 65_536);
        assert.deepEqual(
          childMsgs.messages[0]!.blocks.map((block) => block.kind),
          ["text", "code"],
        );

        // 3. User wrote last and nothing came in between (only a hidden note in a lead):
        //    shows the user's message first and the last message to them before it below.
        server.sent.length = 0;
        const userLastLead = {
          ...lead("lead-user-last"),
          leadSince: DateTime.makeUnsafe(500),
          ...asksCard("user-last-req"),
        } as unknown as OrchestrationV2ThreadShell;
        server.setRecords("lead-user-last", {
          turnItems: [
            userItem(1, "Old prompt"),
            sendToUser(2, "Earlier status sent to user."),
            userItem(3, "Please go ahead with the staging deploy."),
            assistantItem(4, "HIDDEN NOTE AFTER USER"),
            cardItem(5, "user-last-req"),
          ],
        });
        yield* server.ask(userLastLead);
        yield* TestClock.adjust("10 seconds");
        const userLastRef = server.sent[0]![0]!.data.leadWatch!;
        const userLastMsgsRes = yield* callWatch(userLastRef, { action: "messages" });
        const userLastMsgs = decrypt(
          userLastMsgsRes.result!.sealed!,
          userLastMsgsRes.signature,
          "t3-watch-messages",
        ) as { messages: Array<{ role: string; text: string }> };
        assert.deepEqual(
          userLastMsgs.messages.map(({ role, text }) => ({ role, text })),
          [
            { role: "user", text: "Please go ahead with the staging deploy." },
            { role: "assistant", text: "Earlier status sent to user." },
          ],
        );

        // Closed card returns "over" and never leaks context messages.
        yield* server.change(quietUnder(childThread.id));
        assert.strictEqual(
          (yield* callWatch(childRef, { action: "messages" })).result?.outcome,
          "over",
        );
      }),
    ),
);

it.effect("a snoozed question goes off the phone and notifies again once, when it is due", () =>
  run(
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* server.turnOn(true);
      const snoozed = (minutes: number): OrchestrationV2ThreadShell => ({
        ...childAsks("later"),
        tags: [snoozeTag("later", minutes * 60_000, "once")],
      });
      const news = (from: { readonly sent: ReadonlyArray<ReadonlyArray<Sent>> }) =>
        from.sent.filter(([message]) => message!.title !== undefined).length;
      yield* server.ask(childAsks("later"));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(news(server), 1);

      yield* server.change(snoozed(30), "thread.tags-updated");
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(server.sent[1]![0]!.data.leadHandled, [server.sent[0]![0]!.collapseId!]);

      // Back early by hand: the user knows of it. Then away once more.
      yield* server.change(childAsks("later"), "thread.tags-updated");
      yield* server.change(snoozed(40), "thread.tags-updated");
      yield* TestClock.adjust("30 minutes");
      assert.strictEqual(news(server), 1);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(news(server), 2);
      // It says what the first one said.
      const texts = server.sent
        .filter(([message]) => message!.title !== undefined)
        .map(([message]) => [message!.title, message!.subtitle, message!.body]);
      assert.include(texts[0]!.join(), "Ship the secret plan?");
      assert.deepEqual(texts[1], texts[0]);
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(news(server), 2);

      // The row lists nothing for a while, so the question shows although it was put away.
      const { open: _open, ...unlisted } = snoozed(170).pendingRuntimeRequest!;
      yield* server.ask({ ...snoozed(170), pendingRuntimeRequest: unlisted });
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(news(server), 2);
      yield* server.change(snoozed(170), "thread.tags-updated");
      yield* TestClock.adjust("15 minutes");
      assert.strictEqual(news(server), 3);

      // Due while the server was off.
      yield* server.change(snoozed(230), "thread.tags-updated");
      yield* TestClock.adjust("1 minute");
      const secrets = new Map(server.secrets);
      yield* TestClock.adjust("60 minutes");
      const next = yield* makeServer({ secrets, justStarted: true });
      next.put(snoozed(230));
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(news(next), 1);
    }),
  ),
);
