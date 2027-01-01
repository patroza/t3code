import { NodeId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import { isUserCardId, userCardId } from "@t3tools/shared/userCards";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpSchema from "effect/ai/McpSchema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { isLeadChild } from "../orchestration-v2/LeadFamilyFork.ts";
import { leadThreadsOn } from "../orchestration-v2/LeadThreadTurnFork.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { LEAD_FRESH_LIMIT } from "./LeadFreshLimitTool.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "./threadAccess.ts";
import {
  getRecordsWithoutLinks,
  getThreadWithoutLinks,
} from "../orchestration-v2/ThreadWithoutLinksFork.ts";

const ASK_USER = "ask_user";

const AskUserTool = Tool.make(ASK_USER, {
  description:
    "Put one decision for the user on a card and return at once. The card stays in view, however much is written after it, until they answer or you withdraw it. Go on with what does not depend on it, then end your turn: the answer closes the card and arrives as the user's message with your question in it. Only the user can answer it, no agent. If you built the recommended option already, say what is there now, with its link, and offer to keep it or to switch, with what each switch costs.",
  parameters: Schema.Struct({
    question: Schema.optional(
      Schema.String.annotate({
        description:
          "The decision, in one or two short sentences that make sense on their own, in the user's language and without IDs. Commands and code always go in a fenced code block with its language, here and in messages. A short one may be here. A long one goes in the message just before the card, and the question points to it.",
      }),
    ),
    options: Schema.optional(
      Schema.Array(
        Schema.Struct({
          label: Schema.String.annotate({ description: "One to five words." }),
          description: Schema.optional(
            Schema.String.annotate({ description: "What choosing it means, in one line." }),
          ),
        }),
      ).annotate({
        description: "Up to 6 answers to choose from. The user can always type another one.",
      }),
    ),
    recommended: Schema.optional(
      Schema.String.annotate({ description: "The label of the option you recommend." }),
    ),
    withdraw: Schema.optional(
      Schema.String.annotate({
        description:
          "Instead of asking: the requestId of your open card to take down, because another message settled it or it no longer matters.",
      }),
    ),
  }),
  success: Schema.Struct({
    requestId: Schema.String,
    status: Schema.Literals(["open", "already_open", "withdrawn", "already_answered"]),
    note: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService,
    ProjectionStore.ProjectionStoreV2,
    EventSink.EventSinkV2,
    IdAllocator.IdAllocatorV2,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Ask the user")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const AskUserToolkit = Toolkit.make(AskUserTool);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failed = (cause: unknown) =>
  Effect.logWarning("ask-user.failed", { cause }).pipe(
    Effect.andThen(
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The card could not be stored. Try again.",
        }),
      ),
    ),
  );

const MAX_OPTIONS = 6;
const oneLine = (text: string) => text.trim().replace(/\s+/g, " ");

type AskInput = Tool.Parameters<typeof AskUserTool>;

/** The card's question, or why it cannot be shown. */
const cardQuestion = (input: AskInput): OrchestrationV2UserInputQuestion | string => {
  const question = input.question?.trim() ?? "";
  if (question === "") return "Give a `question`, or the `requestId` to `withdraw`.";
  const options = (input.options ?? []).map((option) => ({
    label: oneLine(option.label),
    description: oneLine(option.description ?? ""),
  }));
  if (options.length > MAX_OPTIONS) return `Offer at most ${MAX_OPTIONS} options.`;
  if (options.some((option) => option.label === "")) return "Every option needs a label.";
  if (new Set(options.map((option) => option.label)).size < options.length) {
    return "Two options have the same label.";
  }
  const recommended = input.recommended === undefined ? undefined : oneLine(input.recommended);
  if (recommended !== undefined && !options.some((option) => option.label === recommended)) {
    return "`recommended` must be the label of one of the options.";
  }
  return {
    id: "answer",
    header: "Question",
    question,
    options: options.map(({ label, description }) => ({
      label,
      // Marked here, so the answer that comes back is the label alone.
      description:
        label === recommended
          ? ["Recommended", description].filter(Boolean).join(". ")
          : description || label,
    })),
  };
};

/** Not a failure: an agent reports those to the user, who has just done their part. */
export const answeredCard = (requestId: string) => ({
  requestId,
  status: "already_answered" as const,
  note: "The user's answer closed this card. Nothing is left to do here, and nothing to tell the user.",
});

const loadPendingCards = (
  threadId: Parameters<ProjectionStore.ProjectionStoreV2["Service"]["getThread"]>[0],
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    getRecordsWithoutLinks(projections, threadId, ["runtimeRequests", "turnItems"], {
      runtimeRequestStatuses: ["pending"],
      turnItemTypes: ["user_input_request"],
    }).pipe(
      Effect.map(({ runtimeRequests, turnItems }) => ({
        requests: runtimeRequests.filter((request) => isUserCardId(request.id)),
        turnItems,
      })),
      Effect.catch(failed),
    ),
  );

const askUser = Effect.fn("AskUserTool.ask")(function* (input: AskInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { threadId } = (yield* McpInvocationContext.requireThreadScope(scope, "Asking the user"))
    .thread;
  const open = yield* loadPendingCards(threadId);

  if (input.withdraw !== undefined) {
    const requestId = open.requests.find((request) => request.id === input.withdraw)?.id;
    if (requestId === undefined) {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const closed = isUserCardId(input.withdraw)
        ? yield* projections
            .getRuntimeRequest(threadId, RuntimeRequestId.make(input.withdraw))
            .pipe(Effect.catch(failed))
        : undefined;
      if (closed === undefined) return yield* invalid("This thread has no card with that id.");
      return closed.status === "resolved"
        ? answeredCard(closed.id)
        : { requestId: closed.id, status: "withdrawn" as const };
    }
    const threads = yield* ThreadManagementService;
    yield* threads
      .dispatch({
        type: "thread.user-input.dismiss",
        commandId: yield* newCommandId(),
        threadId,
        requestId,
      })
      .pipe(Effect.mapError(dispatchFailure));
    return { requestId, status: "withdrawn" as const };
  }

  const question = cardQuestion(input);
  if (typeof question === "string") return yield* invalid(question);
  // A retry, or a lead that forgot, must not show the user the same question twice.
  const same = open.requests.find((request) =>
    open.turnItems.some(
      (item) =>
        item.type === "user_input_request" &&
        item.requestId === request.id &&
        item.questions.some(
          (asked) =>
            oneLine(asked.question).toLowerCase() === oneLine(question.question).toLowerCase(),
        ),
    ),
  );
  if (same !== undefined) return { requestId: same.id, status: "already_open" as const };

  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { run, providerTurn } = yield* projections
    .getRunningTurnContext(threadId)
    .pipe(Effect.catch(failed));
  if (run === undefined || run.rootNodeId === null || run.activeAttemptId === null) {
    return yield* invalid("Only a running turn can ask the user.");
  }
  const now = yield* DateTime.now;
  const requestId = RuntimeRequestId.make(
    userCardId(yield* (yield* SecureRandom.SecureRandom).uuidV4()),
  );
  const nodeId = NodeId.make(`node:${requestId}`);
  const providerTurnId = providerTurn?.id ?? null;
  const base = {
    threadId,
    runId: run.id,
    nodeId,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  const eventId = ids.allocate.event({ threadId }).pipe(Effect.catch(failed));
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      ...base,
      id: yield* eventId,
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId,
        runId: run.id,
        parentNodeId: run.rootNodeId,
        rootNodeId: run.rootNodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: run.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...base,
      id: yield* eventId,
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(`turn-item:${requestId}`),
        threadId,
        runId: run.id,
        nodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        // EventSink allocates the real position.
        ordinal: 0,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [question],
        responseMode: "message",
      },
    },
    {
      ...base,
      id: yield* eventId,
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    },
  ];
  const { committed } = yield* eventSink
    .writeIfRunCurrent({
      threadId,
      runId: run.id,
      activeAttemptId: run.activeAttemptId,
      expectedStatus: "running",
      events,
    })
    .pipe(Effect.catch(failed));
  if (!committed) return yield* invalid("Only a running turn can ask the user.");
  return { requestId, status: "open" as const };
});

// actsAsCaller refuses outside clients and callers whose run already ended.
export const layer = McpToolAccess.toLayer(AskUserToolkit, {
  ask_user: McpToolAccess.actsAsCaller(askUser),
});

/** `ask_user` is listed only to leads and their threads, the limit only to leads. Every other thread's tool list stays as it was. */
export const listedToLeads = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return Effect.fnUntraced(function* (request: {
    readonly method: string;
    readonly target: string;
  }) {
    const forLeads = request.target === LEAD_FRESH_LIMIT;
    if (request.method !== "tools/list" || !(forLeads || request.target === ASK_USER)) return true;
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const threadId = Option.getOrUndefined(scope)?.thread?.threadId;
    if (threadId === undefined || !leadThreadsOn()) return false;
    return yield* getThreadWithoutLinks(projections, threadId).pipe(
      Effect.flatMap((thread) =>
        isLeadThread(thread) || forLeads
          ? Effect.succeed(isLeadThread(thread))
          : isLeadChild(projections, thread),
      ),
      Effect.orElseSucceed(() => false),
    );
  });
});
