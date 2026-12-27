import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import {
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeController,
} from "@t3tools/provider-acp/testing";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";

import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import {
  type AntigravityAdapterOptions,
  makeAntigravityAcpAdapterFlavor,
} from "./AntigravityAdapter.ts";

const SESSION_ID = "mock-session-1";
const END_TURN = { stopReason: "end_turn" as const };
const USAGE = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
const QUOTA_ERROR =
  "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.";

const message = (text: string): EffectAcpSchema.SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const command = (name: string, status: "in_progress" | "completed") =>
  ({
    sessionUpdate: status === "completed" ? "tool_call_update" : "tool_call",
    toolCallId: `call_${name}`,
    kind: "execute",
    title: `node ${name}.mjs`,
    rawInput: { CommandLine: `node ${name}.mjs`, WaitMsBeforeAsync: 500 },
    status,
    ...(status === "completed" ? { rawOutput: { output: "done", exit_code: 0 } } : {}),
  }) as EffectAcpSchema.SessionUpdate;
const LAUNCHED_SUBAGENT = {
  sessionUpdate: "tool_call",
  toolCallId: "call_research",
  title: "Run invoke_subagent",
  kind: "other",
  status: "completed",
  rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
} as EffectAcpSchema.SessionUpdate;
const TWO_HOUR_TIMER = {
  sessionUpdate: "tool_call",
  toolCallId: "call_timer",
  title: "Run schedule",
  kind: "other",
  status: "in_progress",
  rawInput: { DurationSeconds: 7200, Prompt: "Check again." },
} as EffectAcpSchema.SessionUpdate;

/** An Antigravity thread whose first turn started `commands` and then hit the account's quota. */
const openAfterQuotaError = Effect.fn("openAfterQuotaError")(function* (
  commands: ReadonlyArray<string>,
  options: {
    readonly duringSecondTurn?: EffectAcpSchema.SessionUpdate;
    readonly secondTurn?: "completed" | "failed";
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-wake-" });
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  yield* fileSystem.makeDirectory(conversations, { recursive: true });
  const writeQuotaError = Effect.sync(() => {
    const db = new NodeSqlite.DatabaseSync(path.join(conversations, `${SESSION_ID}.db`));
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
      );
      db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (17, 3, ?)").run(
        Buffer.from(QUOTA_ERROR),
      );
    } finally {
      db.close();
    }
  });

  const instanceId = ProviderInstanceId.make("antigravity-test");
  const selfInvocation = yield* resolveSelfInvocation();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  let controller: FakeAcpRuntimeController | undefined;
  let prompts = 0;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    Effect.suspend(() =>
      controller!.emitSessionUpdate(
        normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
      ),
    );
  const adapterOptions: AntigravityAdapterOptions = {
    instanceId,
    selfInvocation,
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    models: Effect.succeed([]),
    profileDirectory,
    makeRuntime: (input) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeAcpRuntime({
          sessionId: SESSION_ID,
          initializeResult: defaultAcpInitializeResult({
            agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" },
          }),
          onPrompt: Effect.fn("quotaError.onPrompt")(function* () {
            if (++prompts > 1) {
              if (options.duringSecondTurn !== undefined) yield* send(options.duringSecondTurn);
              yield* send(message("Answer to the user."));
              yield* send(USAGE);
              if (options.secondTurn === "failed") yield* writeQuotaError;
              return END_TURN;
            }
            for (const name of commands) yield* send(command(name, "in_progress"));
            yield* send(message("I'll go on once they finish."));
            yield* send(USAGE);
            yield* writeQuotaError;
            return END_TURN;
          }),
        });
        controller = fake.controller;
        yield* Effect.addFinalizer(() => fake.controller.close());
        return fake.attach(input);
      }),
  };
  const adapter = yield* makeAcpAdapter({
    instanceId,
    selfInvocation,
    flavor: makeAntigravityAcpAdapterFlavor({
      ...adapterOptions,
      random: yield* SecureRandom.SecureRandom,
      fileSystem,
      path,
      host: yield* ProviderHost.ProviderHost,
    }),
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make("thread-antigravity-wake"),
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection: { instanceId, model: "gemini-test-low" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  const thread = yield* harness.ensureThread();
  const first = yield* thread.startTurn("start the commands");
  const failed = yield* first.awaitTerminal();
  assert.equal(failed.status, "failed");
  assert.equal(failed.failure?.class, "usage_limit");

  return {
    harness,
    thread,
    offers,
    send,
    /** What the server reads before it lets a thread change its account. */
    isBusy: harness.session.hasPendingBackgroundWork!,
    /** Queues the latest offered follow-up, as the server does. */
    queueFollowUp: Effect.suspend(() => offers.at(-1)!.dispatchIfCurrent!(Effect.void)).pipe(
      Effect.map((queued) => assert.isTrue(Option.isSome(queued))),
    ),
    /** The queued follow-up is interrupted before the provider starts it. */
    interruptFollowUp: Effect.suspend(() => offers.at(-1)!.onRunEndedWithoutStarting!()),
    runFollowUp: Effect.gen(function* () {
      const turn = yield* thread.startTurn("Background activity updated", {
        createdBy: "agent",
        creationSource: "provider",
      });
      yield* TestClock.adjust("15 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      return harness.assistantText(turn);
    }),
  };
});

describe("Antigravity follow-up interrupted before it starts", () => {
  it.effect("frees the session, and the next wake shows the held output once", () =>
    Effect.gen(function* () {
      const agy = yield* openAfterQuotaError(["fetch", "build"]);
      yield* agy.send(command("fetch", "completed"));
      yield* agy.send(message("The fetch finished."));
      yield* agy.send(USAGE);
      assert.lengthOf(agy.offers, 1);
      yield* agy.queueFollowUp;
      yield* agy.interruptFollowUp;
      yield* TestClock.adjust("3 hours");
      assert.isTrue(yield* agy.isBusy, "the build still runs");

      yield* agy.send(command("build", "completed"));
      yield* agy.send(message("The build finished."));
      assert.lengthOf(agy.offers, 2);
      yield* agy.queueFollowUp;
      yield* TestClock.adjust("3 hours");
      assert.isTrue(yield* agy.isBusy, "the second follow-up is on its way");
      yield* agy.interruptFollowUp;
      yield* agy.send(USAGE);
      assert.isFalse(yield* agy.isBusy, "nothing runs any more");

      yield* agy.send(message("Both are done."));
      yield* agy.send(USAGE);
      assert.lengthOf(agy.offers, 3);
      yield* agy.queueFollowUp;
      const shown = yield* agy.runFollowUp;
      for (const text of ["The fetch finished.", "The build finished.", "Both are done."]) {
        assert.lengthOf(shown.split(text), 2, `"${text}" is shown once`);
      }
      assert.isFalse(yield* agy.isBusy);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect.each([
    {
      work: "a reply that never closes",
      updates: [message("The fetch fin")],
      busyFor: "119 seconds",
      freeAfter: "1 second",
    },
    {
      work: "a subagent whose launch completed",
      updates: [LAUNCHED_SUBAGENT, message("A subagent looks into it."), USAGE],
      busyFor: "29 minutes",
      freeAfter: "1 minute",
    },
    {
      work: "a tool the agent started by itself",
      updates: [command("render", "in_progress"), message("Rendering now."), USAGE],
      busyFor: "29 minutes",
      freeAfter: "1 minute",
    },
    {
      work: "a two-hour timer",
      updates: [TWO_HOUR_TIMER, message("I'll check again in two hours."), USAGE],
      busyFor: "149 minutes",
      freeAfter: "1 minute",
    },
  ] as const)("counts $work as running, but not forever", ({ updates, busyFor, freeAfter }) =>
    Effect.gen(function* () {
      const agy = yield* openAfterQuotaError(["fetch"]);
      yield* agy.send(command("fetch", "completed"));
      for (const update of updates) yield* agy.send(update);
      yield* agy.queueFollowUp;
      yield* agy.interruptFollowUp;
      yield* TestClock.adjust(busyFor);
      assert.isTrue(yield* agy.isBusy);
      yield* TestClock.adjust(freeAfter);
      assert.isFalse(yield* agy.isBusy);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect.each([{ secondTurn: "completed" }, { secondTurn: "failed" }] as const)(
    "a $secondTurn user turn that takes a tool's end leaves nothing running or replayed",
    ({ secondTurn }) =>
      Effect.gen(function* () {
        const agy = yield* openAfterQuotaError(["fetch"], {
          duringSecondTurn: command("render", "completed"),
          secondTurn,
        });
        yield* agy.send(command("fetch", "completed"));
        yield* agy.send(command("render", "in_progress"));
        yield* agy.send(message("Rendering now."));
        yield* agy.queueFollowUp;
        yield* agy.interruptFollowUp;

        const turn = yield* agy.thread.startTurn("What did it say?");
        yield* TestClock.adjust("15 seconds");
        assert.equal((yield* turn.awaitTerminal()).status, secondTurn);
        assert.equal(agy.harness.assistantText(turn), "Answer to the user.");
        assert.lengthOf(agy.offers, 1);
        assert.isFalse(yield* agy.isBusy);
      }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );
});
