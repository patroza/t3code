import { assert, it } from "@effect/vitest";
import type { ClientActivityLease } from "@t3tools/contracts/background";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LeadPushFork from "./LeadPushFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const PHONE = "ExponentPushToken[phone]";
const LEAD_PATH = "/threads/here/lead";

interface Sent {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  readonly data: { readonly deepLink: string };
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
        questions: [{ question: "Ship the secret plan?" }],
      })),
    },
  }) as unknown as Partial<OrchestrationV2ThreadShell>;

const makeServer = Effect.fnUntraced(function* (
  options: {
    readonly flags?: string;
    readonly secrets?: Map<string, Uint8Array>;
    readonly error?: string;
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
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const find = (id: ThreadId) => Effect.sync(() => threads.get(id) ?? null);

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
            getShellSnapshot: () => Effect.sync(() => ({ threads: [...threads.values()] })),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ServerSecretStore.ServerSecretStore, {
            get: (name: string) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
            set: (name: string, value: Uint8Array) => Effect.sync(() => secrets.set(name, value)),
          } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
          Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
            snapshot: Effect.sync(() => ({ leases: clients })),
          } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]),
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
  return {
    push,
    secrets,
    sent,
    clients,
    put,
    turnOn: (includeQuestion = false) =>
      push.set("session", { token: PHONE, on: true, includeQuestion }),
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

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) =>
  test.pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory));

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
          batch.map(({ to, title, body, data }) => ({ to, title, body, data })),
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
      const next = yield* makeServer({ secrets: server.secrets });
      next.put(child, thread("other", { ...under("lead"), ...asking("q2") }));
      yield* TestClock.adjust("1 minute");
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

it.effect("stays quiet for ordinary threads, quick answers and a lead the user looks at", () =>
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

      const looking = {
        visible: true,
        focused: true,
        recentlyInteracted: true,
        scopes: [{ type: "thread", threadId: "lead" }],
        expiresAt: DateTime.makeUnsafe(Number.MAX_SAFE_INTEGER / 2),
      } as unknown as ClientActivityLease;
      server.clients.push(looking);
      yield* server.ask(thread("seen", { ...under("lead"), ...asking("q2") }));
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
