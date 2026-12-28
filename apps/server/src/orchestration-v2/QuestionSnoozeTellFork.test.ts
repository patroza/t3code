import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  canTellSnoozedRequest,
  formatSnoozeTellMessage,
  snoozedTold,
  snoozedUntil,
  snoozeTag,
} from "@t3tools/shared/questionSnooze";
import { isUserCardId, userCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  QuestionSnoozeTell,
  layer as QuestionSnoozeTellLayer,
  snoozeReplacementCardId,
} from "./QuestionSnoozeTellFork.ts";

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

interface HarnessState {
  provider: string;
  tags: Array<string>;
  requests: Map<string, OrchestrationV2RuntimeRequest>;
  items: Map<string, OrchestrationV2TurnItem>;
  dispatched: Array<OrchestrationV2Command>;
  seenCommandIds: Set<string>;
  writtenEvents: Array<OrchestrationV2DomainEvent>;
  failRespond?: boolean;
}

const makeHarness = (initial: {
  readonly provider?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: OrchestrationV2TurnItem;
  readonly failRespond?: boolean;
}) => {
  const state: HarnessState = {
    provider: initial.provider ?? "claudeAgent",
    tags: [...(initial.tags ?? [])],
    requests: new Map([[initial.request.id, initial.request]]),
    items: new Map([[initial.request.id, initial.item]]),
    dispatched: [],
    seenCommandIds: new Set(),
    writtenEvents: [],
    ...(initial.failRespond ? { failRespond: true } : {}),
  };

  const applyEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) => {
    for (const event of events) {
      state.writtenEvents.push(event);
      if (event.type === "runtime-request.updated") {
        state.requests.set(event.payload.id, event.payload);
      } else if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request"
      ) {
        state.items.set(event.payload.requestId, event.payload);
      }
    }
  };

  const orchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    dispatch: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        if (state.seenCommandIds.has(command.commandId)) {
          return {
            accepted: true,
            duplicate: true,
            events: [],
          };
        }
        if (command.type === "runtime-request.respond" && state.failRespond) {
          return yield* Effect.fail("provider session gone");
        }
        state.seenCommandIds.add(command.commandId);
        state.dispatched.push(command);
        if (command.type === "thread.tag.set") {
          if (command.tagged) {
            if (!state.tags.includes(command.tag)) state.tags.push(command.tag);
          } else {
            state.tags = state.tags.filter((t) => t !== command.tag);
          }
        } else if (command.type === "runtime-request.respond") {
          const existing = state.requests.get(command.requestId);
          if (existing !== undefined) {
            state.requests.set(command.requestId, {
              ...existing,
              status: "resolved",
              resolvedAt: now,
            });
          }
        } else if (command.type === "thread.user-input.dismiss") {
          const existing = state.requests.get(command.requestId);
          if (existing !== undefined) {
            state.requests.set(command.requestId, {
              ...existing,
              status: "cancelled",
              resolvedAt: now,
            });
          }
        }
        return { accepted: true, duplicate: false, events: [] };
      }),
  } as unknown as Orchestrator.OrchestratorV2["Service"]);

  const projections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getThread: () =>
      Effect.succeed({
        id: threadId,
        providerInstanceId,
        modelSelection: { provider: state.provider, model: "test-model" },
        tags: [...state.tags],
        activeRunId: runId,
      }),
    getThreadRecords: () =>
      Effect.succeed({
        thread: {
          id: threadId,
          providerInstanceId,
          modelSelection: { provider: state.provider, model: "test-model" },
          tags: [...state.tags],
          activeRunId: runId,
        },
        runs: [
          {
            id: runId,
            status: "waiting",
            activeAttemptId: attemptId,
            rootNodeId,
            providerThreadId,
          },
        ],
      }),
    getRuntimeRequest: (_threadId: ThreadId, requestId: RuntimeRequestId) =>
      Effect.succeed(state.requests.get(requestId)),
    getRuntimeResponseContext: (_threadId: ThreadId, requestId: RuntimeRequestId) =>
      Effect.succeed({
        request: state.requests.get(requestId),
        item: state.items.get(requestId),
        node: {
          id: NodeId.make(`node:${requestId}`),
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
        },
      }),
    getRunningTurnContext: () =>
      Effect.succeed({
        run: { id: runId, rootNodeId, activeAttemptId: attemptId, providerThreadId },
        providerThread: { providerSessionId },
        providerTurn: { id: providerTurnId },
      }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  const eventSink = Layer.succeed(EventSink.EventSinkV2, {
    write: ({ events }: { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
      Effect.sync(() => {
        applyEvents(events);
        return { storedEvents: [] };
      }),
    writeIfRunCurrent: ({
      events,
    }: {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    }) =>
      Effect.sync(() => {
        applyEvents(events);
        return { committed: true, storedEvents: [] };
      }),
  } as unknown as EventSink.EventSinkV2["Service"]);

  const providerSessions = Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
    get: () =>
      Effect.succeedSome({
        providerSession: {
          driver: state.provider,
          capabilities: { turns: { supportsActiveSteering: false } },
        },
      }),
  } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]);

  const layer = QuestionSnoozeTellLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        orchestrator,
        projections,
        eventSink,
        providerSessions,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ),
    ),
  );

  return { state, layer };
};

it.effect(
  "snoozes a non-blocking ask_user card, leaves it pending, and tells the thread exactly once across retries/restarts",
  () =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make(userCardId("11111111-2222-4333-8444-555555555555"));
      const harness = makeHarness({
        request: {
          id: requestId,
          nodeId: NodeId.make(`node:${requestId}`),
          providerTurnId,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
        item: {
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
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* QuestionSnoozeTell;
        const first = yield* service.tell({ threadId, requestId, until, choice: "c1" });
        assert.strictEqual(first.requestId, requestId);

        // Card stays pending (never resolved as answered), and tag records `.t`.
        assert.strictEqual(harness.state.requests.get(requestId)?.status, "pending");
        assert.isTrue(snoozedTold({ tags: harness.state.tags }, requestId));
        assert.strictEqual(snoozedUntil({ tags: harness.state.tags }, requestId), untilMs);

        // Exactly one durable message dispatched with anti-approval wording.
        const messages = harness.state.dispatched.filter((c) => c.type === "message.dispatch");
        assert.lengthOf(messages, 1);
        const message = messages[0]!;
        if (message.type !== "message.dispatch") return;
        assert.include(message.text, "This is NOT an answer");
        assert.include(message.text, "neither yes, nor no, nor a choice of the recommended option");
        assert.include(message.text, "Do NOT do anything that needed this answer");
        assert.include(message.text, "Do not ask this same question again");
        assert.include(
          message.text,
          "Postponed question: Should I drop the legacy table and deploy?",
        );
        assert.deepEqual(message.dispatchMode, { type: "queue_after_active" });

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
  "unblocks a blocking user_input tool call with the notice while keeping the question as a snoozed non-blocking card",
  () =>
    Effect.gen(function* () {
      const blockingId = RuntimeRequestId.make(
        "runtime-request:provider:claudeAgent:native-request:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      );
      const harness = makeHarness({
        provider: "claudeAgent",
        request: {
          id: blockingId,
          nodeId: NodeId.make(`node:${blockingId}`),
          providerTurnId,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId },
          createdAt: now,
          resolvedAt: null,
        },
        item: {
          id: TurnItemId.make(`turn-item:${blockingId}`),
          threadId,
          runId,
          nodeId: NodeId.make(`node:${blockingId}`),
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
          requestId: blockingId,
          questions: sampleQuestions,
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* QuestionSnoozeTell;
        const result = yield* service.tell({
          threadId,
          requestId: blockingId,
          until,
          choice: "blk1",
        });

        const expectedCardId = snoozeReplacementCardId(blockingId);
        assert.strictEqual(result.requestId, expectedCardId);
        assert.isTrue(isUserCardId(expectedCardId));

        // Blocking call was resolved with the postponement notice (<= 500 chars for Muse).
        assert.strictEqual(harness.state.requests.get(blockingId)?.status, "resolved");
        const respond = harness.state.dispatched.find((c) => c.type === "runtime-request.respond");
        assert.isDefined(respond);
        if (respond?.type === "runtime-request.respond") {
          const answerText = String(respond.answers?.["q1"] ?? "");
          assert.isAtMost(answerText.length, 500);
          assert.include(answerText, "This is NOT an answer");
        }

        // Replacement non-blocking card is pending with the exact same questions and snoozed with `.t`.
        const replacement = harness.state.requests.get(expectedCardId);
        assert.strictEqual(replacement?.status, "pending");
        assert.deepEqual(replacement?.responseCapability, { type: "message" });
        const replacementItem = harness.state.items.get(expectedCardId);
        assert.strictEqual(replacementItem?.type, "user_input_request");
        if (replacementItem?.type === "user_input_request") {
          assert.deepEqual(replacementItem.questions, sampleQuestions);
          assert.strictEqual(replacementItem.responseMode, "message");
        }
        assert.isTrue(snoozedTold({ tags: harness.state.tags }, expectedCardId));
        assert.strictEqual(snoozedUntil({ tags: harness.state.tags }, expectedCardId), untilMs);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("rolls back the replacement card and snooze tag if unblocking the provider fails", () =>
  Effect.gen(function* () {
    const blockingId = RuntimeRequestId.make(
      "runtime-request:provider:claudeAgent:native-request:11111111-2222-4333-8444-666666666666",
    );
    const harness = makeHarness({
      provider: "claudeAgent",
      failRespond: true,
      request: {
        id: blockingId,
        nodeId: NodeId.make(`node:${blockingId}`),
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: null,
      },
      item: {
        id: TurnItemId.make(`turn-item:${blockingId}`),
        threadId,
        runId,
        nodeId: NodeId.make(`node:${blockingId}`),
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
        requestId: blockingId,
        questions: sampleQuestions,
      },
    });

    const outcome = yield* Effect.flatMap(QuestionSnoozeTell, (service) =>
      service.tell({ threadId, requestId: blockingId, until, choice: "fail" }),
    ).pipe(Effect.result, Effect.provide(harness.layer));

    assert.isTrue(outcome._tag === "Failure");
    const expectedCardId = snoozeReplacementCardId(blockingId);
    // Original blocking request stays pending; replacement card was dismissed and tag removed.
    assert.strictEqual(harness.state.requests.get(blockingId)?.status, "pending");
    assert.strictEqual(harness.state.requests.get(expectedCardId)?.status, "cancelled");
    assert.isFalse(snoozedTold({ tags: harness.state.tags }, expectedCardId));
  }),
);

it("enforces provider, kind, and tag length invariants", () => {
  const indefinite = Date.parse("9999-12-31T23:59:59.000Z");
  const tag = snoozeTag(
    "runtime-request:provider:codex:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    indefinite,
    "abcd",
    true,
  );
  assert.isAtMost(tag.length, 64);
  assert.isTrue(snoozedTold({ tags: [tag] }, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));

  const notice = formatSnoozeTellMessage({ untilMs: indefinite });
  assert.isAtMost(notice.length, 500);
  assert.include(notice, "later (no set time)");

  // Approvals never qualify.
  assert.isFalse(
    canTellSnoozedRequest("claudeAgent", {
      kind: "command",
      responseCapability: { type: "live" },
    }),
  );
  // Blocking questions with allowCustomAnswer: false (e.g. ACP permission question / strict form) never qualify.
  assert.isFalse(
    canTellSnoozedRequest("antigravity", {
      kind: "user_input",
      responseCapability: { type: "live" },
      questions: [{ allowCustomAnswer: false }],
    }),
  );
  // Blocking Pi questions do not qualify, while non-blocking ask_user on Pi does.
  assert.isFalse(
    canTellSnoozedRequest("pi", {
      kind: "user_input",
      responseCapability: { type: "live" },
      questions: [{ allowCustomAnswer: true }],
    }),
  );
  assert.isTrue(
    canTellSnoozedRequest("pi", {
      kind: "user_input",
      responseCapability: { type: "message" },
      questions: [{ allowCustomAnswer: false }],
    }),
  );
  // Blocking Claude / Codex / Muse with free text qualify.
  for (const provider of ["claudeAgent", "codex", "muse", "antigravity", "opencode", "copilot"]) {
    assert.isTrue(
      canTellSnoozedRequest(provider, {
        kind: "user_input",
        responseCapability: { type: "live" },
        questions: [{ allowCustomAnswer: undefined }],
      }),
    );
  }
});
