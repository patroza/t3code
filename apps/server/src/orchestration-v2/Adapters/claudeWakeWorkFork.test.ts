import { assert, it } from "@effect/vitest";
import { MessageId, NodeId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";

const modelSelection: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-haiku-4-5",
};
const SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const threadId = ThreadId.make("thread-wake-work");
const runId = RunId.make("run-1");

it.effect.each([
  { from: "a timer it set", work: { runIds: [runId] } },
  { from: "a finished command", work: { taskIds: ["task-1"] } },
])("a wake from $from says which work it is for", ({ work }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wake-" });
      const fake = yield* makeFakeClaudeQueryRunner({ sessionId: "session-1", manual: true });
      const offered = yield* Deferred.make<ProviderContinuationRequest>();
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: SETTINGS,
        environment: { CLAUDE_CONFIG_DIR: configDir },
        attachmentsDir: configDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: fake.runner,
        continuationRequests: {
          offer: (request) => Effect.asVoid(Deferred.succeed(offered, request)),
        },
        resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const harness = yield* AdapterHarness.open(adapter, {
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* harness.ensureThread({
        threadId,
        title: "Wake",
        modelSelection,
        runtimePolicy,
      });
      const providerThread = thread.currentProviderThread();
      yield* harness.session.startTurn({
        appThread: { ...thread.appThread, activeProviderThreadId: providerThread.id },
        threadId,
        runId,
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-1"),
        rootNodeId: NodeId.make("node-1"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-1"),
          text: "Check the build",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const { controller } = fake;
      const isTimer = "runIds" in work;
      if (isTimer) {
        const scheduledFor = DateTime.toEpochMillis(yield* DateTime.now) + 60_000;
        yield* controller.emitAndWait(
          F.assistantToolUse({ id: "tool-1", name: "ScheduleWakeup", input: { delaySeconds: 60 } }),
        );
        yield* controller.emitAndWait(
          F.toolResult(
            { toolUseId: "tool-1", content: "Scheduled." },
            { toolUseResult: { scheduledFor, clampedDelaySeconds: 60, wasClamped: false } },
          ),
        );
      } else
        yield* controller.emitAndWait(
          F.taskStarted({
            taskId: "task-1",
            toolUseId: "tool-1",
            description: "Build",
            isBackgrounded: true,
            taskType: "local_bash",
          }),
        );
      yield* controller.emitAndWait(F.result({ result: "Later." }));
      yield* harness.awaitMatchingEvent(() => harness.terminals().length === 1, "the turn's end");
      if (isTimer) yield* TestClock.adjust("60 seconds");
      else
        yield* controller.emitAndWait(
          F.taskNotification({ taskId: "task-1", toolUseId: "tool-1", summary: "Built." }),
        );
      yield* controller.emitAndWait(F.init());
      assert.deepEqual((yield* Deferred.await(offered)).work, work);
    }),
  ).pipe(Effect.provide(AdapterHarness.testLayer())),
);
