import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type { ClientActivityLease } from "@t3tools/contracts/background";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LeadNotifyEvent } from "@t3tools/contracts/leadThreadRpc";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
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
  readonly body: string;
  readonly data: {
    readonly deepLink: string;
    readonly leadNotify?: { readonly id: string; readonly environmentId: string };
    readonly leadHandled?: ReadonlyArray<string>;
  };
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
    /** Expo cannot be reached while it says so. */
    readonly isOffline?: () => boolean;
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
    put,
    turnOn: (includeQuestion = false) =>
      push.set("session", { token: PHONE, on: true, includeQuestion }),
    /** A thread changes in a way that may end what it asked. */
    change: (next: OrchestrationV2ThreadShell, type = "runtime-request.updated") => {
      put(next);
      return Queue.offer(events, {
        type,
        threadId: next.id,
        payload: { status: "resolved", kind: "user_input" },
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
    Effect.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layer)),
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
  options: { readonly canShow?: boolean } = {},
) {
  const { canShow = true } = options;
  const state = { usedAt: yield* Clock.currentTimeMillis, awake: true };
  const shown: Array<LeadNotifyEvent & { readonly type: "show" }> = [];
  const closed: Array<string> = [];
  return {
    shown,
    closed,
    use: Effect.map(Clock.currentTimeMillis, (now) => void (state.usedAt = now)),
    /** Asleep, off or out of reach: the server hears nothing, not even a goodbye. */
    vanish: () => void (state.awake = false),
    connect: (server: Server, showing?: ReadonlyArray<string>) =>
      server.push.devices!.connect(deviceId, showing).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (!state.awake) return;
            if (event.type === "close") return void closed.push(event.id);
            if (event.type === "show" && canShow) shown.push(event);
            const idleMs = (yield* Clock.currentTimeMillis) - state.usedAt;
            const isShown = event.type === "show" && canShow;
            yield* server.push.devices!.reply({ id: event.id, idleMs, shown: isShown });
          }),
        ),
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
        questions: [{ question }],
      })),
    },
  } as unknown as Partial<OrchestrationV2ThreadShell>;
};

it.effect("a computer and a phone that wants it show the same question in one line", () =>
  run(
    Effect.gen(function* () {
      const code = "Did this **work**?\n\n```powershell\nGet-Service `t3`\n```";
      const long = "Should the release wait for the new icons, ".repeat(8);
      const cases = [
        [{ ...lead("own"), ...asksText("q", "Ship it?") }, "Lead own", "Ship it?"],
        [
          thread("child", { ...under("lead"), ...asksText("q", code) }),
          "Lead lead",
          "Did this work? Get-Service t3",
        ],
        [
          thread("child", { ...under("lead"), ...asksText("q", long) }),
          "Lead lead",
          "Should the release wait for the new icons, Should the release wait for the new icons, Should the release wait for the new icons, Should the release wait for…",
        ],
        [
          thread("child", { ...under("lead"), ...asksText("q", "漢".repeat(300)) }),
          "Lead lead",
          `${"漢".repeat(159)}…`,
        ],
      ] as const;
      for (const [asker, title, text] of cases) {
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
          [[[title, text]]],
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
