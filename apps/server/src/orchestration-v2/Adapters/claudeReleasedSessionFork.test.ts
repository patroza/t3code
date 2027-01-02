// oxlint-disable effecttsgo/node-builtin-import -- the fixture writes a Claude transcript by path
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { MessageId, NodeId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { ClaudeSdkFrames, makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";
import { CLAUDE_COMPACTION_TITLE } from "./claudePreparedCompaction.ts";

const SOURCE = "22222222-2222-4222-8222-222222222222";
const COPY = "33333333-3333-4333-8333-333333333333";
const uuid = (index: number) => `bbbbbbbb-0000-4000-8000-${String(index).padStart(12, "0")}`;
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const lines = (entries: ReadonlyArray<object>) =>
  entries.map((entry) => `${json(entry)}\n`).join("");
const entry = (index: number, type: "user" | "assistant", text: string) => ({
  type,
  uuid: uuid(index),
  parentUuid: index === 1 ? null : uuid(index - 1),
  sessionId: SOURCE,
  isSidechain: false,
  timestamp: "2026-12-10T00:00:00.000Z",
  message:
    type === "user"
      ? { role: "user", content: [{ type: "text", text }] }
      : { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
});

const modelSelection: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-haiku-4-5",
};
const threadId = ThreadId.make("thread-released");
const SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const layerTest = AdapterHarness.testLayer();

/** A thread at work, with a finished compaction of everything but its last answer. */
const workingThread = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-released-" });
  const projectDir = NodePath.join(configDir, "projects", "-workspace");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  const cut = entry(1, "user", "Run the steps");
  yield* fileSystem.writeFileString(
    NodePath.join(projectDir, `${SOURCE}.jsonl`),
    lines([cut, entry(2, "assistant", "LAST-ANSWER")]),
  );
  const copyPath = NodePath.join(projectDir, `${COPY}.jsonl`);
  yield* fileSystem.writeFileString(
    copyPath,
    lines([
      {
        ...cut,
        uuid: uuid(11),
        sessionId: COPY,
        forkedFrom: { sessionId: SOURCE, messageUuid: uuid(1) },
      },
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: COPY },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: uuid(12),
        parentUuid: null,
        logicalParentUuid: uuid(11),
        sessionId: COPY,
      },
      {
        type: "user",
        uuid: uuid(13),
        parentUuid: uuid(12),
        isCompactSummary: true,
        sessionId: COPY,
        message: { role: "user", content: "SUMMARY" },
      },
    ]),
  );

  const fake = yield* makeFakeClaudeQueryRunner({ sessionId: SOURCE, manual: true });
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
    resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const open = Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const harness = yield* AdapterHarness.open(adapter, {
      threadId,
      modelSelection,
      runtimePolicy,
      backgroundCompaction: Effect.succeed(true),
    }).pipe(Scope.provide(scope));
    return { harness, close: Scope.close(scope, Exit.void) };
  });
  const first = yield* open;
  const thread = yield* first.harness.ensureThread({
    threadId,
    title: "Released",
    modelSelection,
    runtimePolicy,
  });
  const providerThread = thread.currentProviderThread();
  yield* first.harness.session.startTurn({
    appThread: { ...thread.appThread, activeProviderThreadId: providerThread.id },
    threadId,
    runId: RunId.make("run-1"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("attempt-1"),
    rootNodeId: NodeId.make("node-1"),
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("message-1"),
      text: "Run the steps",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  });
  return {
    fileSystem,
    copyPath,
    first,
    open,
    endTurn: Effect.gen(function* () {
      yield* fake.controller.emitAndWait(ClaudeSdkFrames.result({ result: "LAST-ANSWER" }));
      yield* first.harness.awaitMatchingEvent(
        () => first.harness.terminals().length === 1,
        "the turn's end",
      );
    }),
    applyInput: {
      providerThread,
      prepared: { nativeThreadId: COPY, sourceNativeThreadId: SOURCE, cutPoint: uuid(1) },
      modelSelection,
    },
  };
});

it.effect("the next session applies a released one's compaction, with what came after it", () =>
  Effect.gen(function* () {
    const h = yield* workingThread();
    yield* h.endTurn;
    yield* h.first.close;

    const next = (yield* h.open).harness.session;
    assert.isFalse(yield* next.preparedCompactionBlocked!(h.applyInput.providerThread));
    const applied = yield* next.applyPreparedCompaction!(h.applyInput);
    assert.equal(applied?.nativeThreadRef?.nativeId, COPY);
    const copy = yield* h.fileSystem.readFileString(h.copyPath);
    assert.include(copy, "SUMMARY");
    assert.include(copy, "LAST-ANSWER");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a session closed in the middle of its work resumes its own conversation first", () =>
  Effect.gen(function* () {
    const h = yield* workingThread();
    yield* h.first.close;

    const next = (yield* h.open).harness.session;
    assert.isTrue(yield* next.preparedCompactionBlocked!(h.applyInput.providerThread));
    assert.strictEqual(
      yield* next.applyPreparedCompaction!(h.applyInput),
      h.applyInput.providerThread,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("discards a kept copy without its session, unless somebody continued it", () =>
  Effect.gen(function* () {
    const h = yield* workingThread();
    yield* h.endTurn;
    const { prepared } = h.applyInput;
    const kept = yield* h.first.harness.session.keepPreparedCompaction!(prepared);
    yield* h.first.close;

    const unused = yield* h.fileSystem.readFileString(h.copyPath);
    const continued = unused + lines([{ ...entry(20, "user", "Somebody else"), sessionId: COPY }]);
    yield* h.fileSystem.writeFileString(h.copyPath, continued);
    yield* kept!.discardPreparedCompaction!(prepared);
    assert.equal(yield* h.fileSystem.readFileString(h.copyPath), continued);
    yield* h.fileSystem.writeFileString(h.copyPath, unused);
    yield* kept!.discardPreparedCompaction!(prepared);
    assert.isFalse(yield* h.fileSystem.exists(h.copyPath));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
