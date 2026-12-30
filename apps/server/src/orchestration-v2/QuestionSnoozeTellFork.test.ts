import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { SourceRef } from "@t3tools/contracts/identity";
import { LEAD_THREAD_WS_METHODS } from "@t3tools/contracts/leadThreadRpc";
import type {
  OrchestrationV2Command,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import {
  canTellSnoozedRequest,
  formatSnoozeTellMessage,
  parseSnoozeTellUntil,
  snoozedTold,
  snoozedUntil,
  snoozeTag,
  snoozeTellMessageId,
} from "@t3tools/shared/questionSnooze";
import { userCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeLeadThreadWsHandlers } from "./LeadThreadMessagesFork.ts";
import { staysSettled } from "./LeadThreadSettledFork.ts";
import { isReport } from "./LeadReportsFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { QuestionSnoozeTell, layer as QuestionSnoozeTellLayer } from "./QuestionSnoozeTellFork.ts";
import type { ThreadManagementService } from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-1");
const providerInstanceId = ProviderInstanceId.make("claude-1");
const runId = RunId.make("run-1");
const attemptId = RunAttemptId.make("attempt-1");
const rootNodeId = NodeId.make("node-root");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const providerTurnId = ProviderTurnId.make("provider-turn-1");
const providerSessionId = ProviderSessionId.make("provider-session-1");
const until = "2026-12-28T19:00:00.000Z";
const untilMs = Date.parse(until);
const now = DateTime.makeUnsafe("2026-12-28T17:00:00.000Z");

const sampleQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
  {
    id: "q1",
    header: "Deploy",
    question: "Should I drop the legacy table and deploy?",
    options: [
      { label: "Yes, deploy", description: "Recommended. Drops legacy table." },
      { label: "Wait", description: "Keep legacy table." },
    ],
  },
];

const makeRequest = (
  requestId: RuntimeRequestId,
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"] = { type: "message" },
): OrchestrationV2RuntimeRequest => ({
  id: requestId,
  nodeId: NodeId.make(`node:${requestId}`),
  providerTurnId,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability,
  createdAt: now,
  resolvedAt: null,
});

const makeItem = (requestId: RuntimeRequestId): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(`turn-item:${requestId}`),
  threadId,
  runId,
  nodeId: NodeId.make(`node:${requestId}`),
  providerThreadId,
  providerTurnId,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "waiting",
  title: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  type: "user_input_request",
  requestId,
  questions: sampleQuestions,
  responseMode: "message",
});

const makeHarness = (initial: {
  readonly tags?: ReadonlyArray<string>;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: OrchestrationV2TurnItem;
  readonly failOn?: "message.dispatch" | "thread.tag.set";
}) => {
  const state = {
    tags: [...(initial.tags ?? [])],
    requests: new Map([[initial.request.id, initial.request]]),
    items: new Map([[initial.request.id, initial.item]]),
    dispatched: [] as Array<OrchestrationV2Command>,
    seenCommandIds: new Set<string>(),
    failOn: initial.failOn as "message.dispatch" | "thread.tag.set" | undefined,
  };

  const orchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    dispatch: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        if (state.seenCommandIds.has(command.commandId)) {
          return { accepted: true, duplicate: true, events: [] };
        }
        if (state.failOn === command.type) {
          return yield* Effect.fail(`simulated ${command.type} failure`);
        }
        state.seenCommandIds.add(command.commandId);
        state.dispatched.push(command);
        if (command.type === "thread.tag.set") {
          if (command.tagged) {
            if (!state.tags.includes(command.tag)) state.tags.push(command.tag);
          } else {
            state.tags = state.tags.filter((t) => t !== command.tag);
          }
        }
        return { accepted: true, duplicate: false, events: [] };
      }),
  } as unknown as Orchestrator.OrchestratorV2["Service"]);

  const projections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getThreadRecords: () =>
      Effect.succeed({
        thread: {
          id: threadId,
          providerInstanceId,
          tags: [...state.tags],
        },
      }),
    getRuntimeResponseContext: (_threadId: ThreadId, requestId: RuntimeRequestId) =>
      Effect.succeed({
        request: state.requests.get(requestId),
        item: state.items.get(requestId),
        node: { id: NodeId.make(`node:${requestId}`), runId, parentNodeId: rootNodeId, rootNodeId },
      }),
    getRunningTurnContext: () =>
      Effect.succeed({
        run: { id: runId, rootNodeId, activeAttemptId: attemptId, providerThreadId },
        providerThread: { providerSessionId },
        providerTurn: { id: providerTurnId },
      }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  const providerSessions = Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
    get: () =>
      Effect.succeedSome({
        providerSession: {
          driver: "claudeAgent",
          capabilities: { turns: { supportsActiveSteering: false } },
        },
      }),
  } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]);

  const layer = QuestionSnoozeTellLayer.pipe(
    Layer.provide(Layer.mergeAll(orchestrator, projections, providerSessions)),
  );

  return { state, layer };
};

it.effect(
  "snoozes a non-blocking ask_user card, leaves it pending, and tells the thread exactly once",
  () =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make(userCardId("11111111-2222-4333-8444-555555555555"));
      const harness = makeHarness({
        request: makeRequest(requestId),
        item: makeItem(requestId),
      });

      yield* Effect.gen(function* () {
        const service = yield* QuestionSnoozeTell;
        const first = yield* service.tell({ threadId, requestId, until, choice: "c1" });
        assert.strictEqual(first.requestId, requestId);

        // Card stays pending (never resolved as answered), and tag records `.t`.
        assert.strictEqual(harness.state.requests.get(requestId)?.status, "pending");
        assert.isTrue(snoozedTold({ tags: harness.state.tags }, requestId));
        assert.strictEqual(snoozedUntil({ tags: harness.state.tags }, requestId), untilMs);

        // Message was dispatched BEFORE the `.t` tag.
        assert.deepEqual(
          harness.state.dispatched.map((c) => c.type),
          ["message.dispatch", "thread.tag.set"],
        );
        const message = harness.state.dispatched[0]!;
        if (message.type !== "message.dispatch") return;
        assert.strictEqual(message.messageId, snoozeTellMessageId(requestId));
        // T3 Code's words, not the user's, and no report that waits for a lead's turn to end.
        assert.strictEqual(message.createdBy, "agent");
        assert.isFalse(isReport(message));
        assert.include(message.text, "This is NOT an answer");
        assert.include(message.text, "neither yes, nor no, nor a choice of the recommended option");
        assert.include(message.text, "Do NOT do anything that needed this answer");
        assert.include(message.text, "Do not ask this same question again");
        assert.include(
          message.text,
          "Postponed question: Should I drop the legacy table and deploy?",
        );

        // Calling tell again (e.g. changing time or after restart) sends NO second message.
        const later = "2026-12-28T21:00:00.000Z";
        yield* service.tell({ threadId, requestId, until: later, choice: "c2" });
        assert.lengthOf(
          harness.state.dispatched.filter((c) => c.type === "message.dispatch"),
          1,
        );
        assert.isTrue(snoozedTold({ tags: harness.state.tags }, requestId));
        assert.strictEqual(
          snoozedUntil({ tags: harness.state.tags }, requestId),
          Date.parse(later),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "leaves no .t tag if message.dispatch fails, and deduplicates the message if tagging fails and is retried",
  () =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make(userCardId("22222222-3333-4444-8555-666666666666"));
      const harness = makeHarness({
        request: makeRequest(requestId),
        item: makeItem(requestId),
        failOn: "message.dispatch",
      });

      yield* Effect.gen(function* () {
        const service = yield* QuestionSnoozeTell;
        // 1. Dispatch failure: no `.t` tag is written, so the user can retry.
        const failedDispatch = yield* service
          .tell({ threadId, requestId, until, choice: "c1" })
          .pipe(Effect.result);
        assert.strictEqual(failedDispatch._tag, "Failure");
        assert.isFalse(snoozedTold({ tags: harness.state.tags }, requestId));
        assert.isEmpty(harness.state.dispatched);

        // 2. Simulated crash between message.dispatch and thread.tag.set.
        harness.state.failOn = "thread.tag.set";
        const failedTag = yield* service
          .tell({ threadId, requestId, until, choice: "c2" })
          .pipe(Effect.result);
        assert.strictEqual(failedTag._tag, "Failure");
        assert.isFalse(snoozedTold({ tags: harness.state.tags }, requestId));
        assert.lengthOf(
          harness.state.dispatched.filter((c) => c.type === "message.dispatch"),
          1,
        );

        // 3. Retry succeeds: message.dispatch is deduplicated by commandId (still 1 message), tag is set.
        harness.state.failOn = undefined;
        yield* service.tell({ threadId, requestId, until, choice: "c3" });
        assert.lengthOf(
          harness.state.dispatched.filter((c) => c.type === "message.dispatch"),
          1,
        );
        assert.isTrue(snoozedTold({ tags: harness.state.tags }, requestId));
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "enforces operate identity claim and carries source attribution on questionSnooze.tell",
  () =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make(userCardId("33333333-4444-4555-8666-777777777777"));
      const harness = makeHarness({
        request: makeRequest(requestId),
        item: makeItem(requestId),
      });
      const source: SourceRef = { kind: "person", personId: "person-1" } as unknown as SourceRef;
      const sqlLayer = Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient);
      const getTurnItem = (() =>
        Effect.undefined) as unknown as ThreadManagementService["Service"]["getTurnItem"];

      yield* Effect.gen(function* () {
        const blockedHandlers = yield* makeLeadThreadWsHandlers(getTurnItem, "sess-1", () =>
          Effect.fail({ message: "Claim your identity before operating." }),
        );
        const denied = yield* blockedHandlers[LEAD_THREAD_WS_METHODS.questionSnoozeTell]({
          threadId,
          requestId,
          until,
          choice: "denied",
        }).pipe(Effect.result);
        assert.strictEqual(denied._tag, "Failure");
        assert.isEmpty(harness.state.dispatched);

        const allowedHandlers = yield* makeLeadThreadWsHandlers(getTurnItem, "sess-1", () =>
          Effect.succeed(source),
        );
        yield* allowedHandlers[LEAD_THREAD_WS_METHODS.questionSnoozeTell]({
          threadId,
          requestId,
          until,
          choice: "allowed",
        });
        assert.lengthOf(harness.state.dispatched, 2);
        for (const command of harness.state.dispatched) {
          assert.deepEqual("source" in command ? command.source : undefined, source);
        }
      }).pipe(Effect.provide(Layer.merge(harness.layer, sqlLayer)));
    }),
);

it.effect("refuses blocking live requests and keeps settled leads settled", () =>
  Effect.gen(function* () {
    const blockingId = RuntimeRequestId.make(
      "runtime-request:provider:claudeAgent:native-request:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    );
    const harness = makeHarness({
      request: makeRequest(blockingId, { type: "live", providerSessionId }),
      item: makeItem(blockingId),
    });

    const outcome = yield* Effect.flatMap(QuestionSnoozeTell, (service) =>
      service.tell({ threadId, requestId: blockingId, until, choice: "blk" }),
    ).pipe(Effect.result, Effect.provide(harness.layer));
    assert.strictEqual(outcome._tag, "Failure");
    assert.isEmpty(harness.state.dispatched);

    // A settled lead stays settled when a snooze-tell notice is dispatched to it.
    assert.isTrue(
      staysSettled(
        {
          tags: [LEAD_THREAD_TAG],
          lineage: { relationshipToParent: null },
          settledOverride: "settled",
        },
        {
          messageId: snoozeTellMessageId(blockingId) as never,
          createdBy: "user",
          scheduledTaskId: undefined,
          notification: undefined,
          delegatedCompletion: undefined,
          restartContinuationOfRunId: undefined,
          usageLimitContinuationOfRunId: undefined,
        },
      ),
    );
  }),
);

it("enforces eligibility, tag length, and notice round-trip invariants", () => {
  const indefinite = Date.parse("9999-12-31T23:59:59.000Z");
  const tag = snoozeTag(
    "runtime-request:provider:codex:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    indefinite,
    "abcd",
    true,
  );
  assert.isAtMost(tag.length, 64);
  assert.isTrue(snoozedTold({ tags: [tag] }, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));

  assert.deepEqual(parseSnoozeTellUntil(formatSnoozeTellMessage({ untilMs })), {
    kind: "until",
    untilIso: "2026-12-28T19:00:00.000Z",
  });
  assert.deepEqual(parseSnoozeTellUntil(formatSnoozeTellMessage({ untilMs: indefinite })), {
    kind: "indefinite",
  });

  // Only non-blocking user_input qualifies.
  assert.isTrue(
    canTellSnoozedRequest({ kind: "user_input", responseCapability: { type: "message" } }),
  );
  assert.isFalse(
    canTellSnoozedRequest({ kind: "user_input", responseCapability: { type: "live" } }),
  );
  assert.isFalse(canTellSnoozedRequest({ kind: "command", responseCapability: { type: "live" } }));
});
