/**
 * Fork: snoozes a question and tells the thread to carry on without the user.
 * Blocking questions are converted to a snoozed `ask-user:` card before unblocking the tool call.
 */
import {
  CommandId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { QuestionSnoozeTellError } from "@t3tools/contracts/leadThreadRpc";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  canTellSnoozedRequest,
  formatSnoozeTellMessage,
  snoozedTold,
  snoozeTag,
} from "@t3tools/shared/questionSnooze";
import { questionPreview, userCardId } from "@t3tools/shared/userCards";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { getRecordsWithoutLinks, getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

export interface QuestionSnoozeTellInput {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly until: string;
  readonly choice: string;
}

export class QuestionSnoozeTell extends Context.Service<
  QuestionSnoozeTell,
  {
    readonly tell: (
      input: QuestionSnoozeTellInput,
    ) => Effect.Effect<{ readonly requestId: RuntimeRequestId }, QuestionSnoozeTellError>;
  }
>()("t3/orchestration-v2/QuestionSnoozeTellFork/QuestionSnoozeTell") {}

const fnv1a64 = (input: string, seed: bigint): string => {
  let hash = seed;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
};

/** Deterministic replacement `ask-user:` card id so retries after a crash never duplicate it. */
export const snoozeReplacementCardId = (requestId: string): RuntimeRequestId => {
  const hex =
    fnv1a64(`snooze-tell-card:a:${requestId}`, 0xcbf29ce484222325n) +
    fnv1a64(`snooze-tell-card:b:${requestId}`, 0x84222325cbf29ce4n);
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return RuntimeRequestId.make(userCardId(uuid));
};

const failWith = (
  input: Pick<QuestionSnoozeTellInput, "threadId" | "requestId">,
  message: string,
  cause?: unknown,
) =>
  Effect.fail(
    new QuestionSnoozeTellError({
      threadId: input.threadId,
      requestId: input.requestId,
      message,
      ...(cause === undefined ? {} : { cause }),
    }),
  );

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const chooseDispatchMode = Effect.fnUntraced(function* (threadId: ThreadId) {
    let dispatchMode: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"] = { type: "queue_after_active" };
    const {
      run: activeRun,
      providerThread: activeProviderThread,
      providerTurn: activeProviderTurn,
    } = yield* projections.getRunningTurnContext(threadId);
    if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
      const activeSession = yield* providerSessions.get(activeProviderThread.providerSessionId);
      if (
        Option.isSome(activeSession) &&
        activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
      ) {
        dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
      }
    }
    return dispatchMode;
  });

  const tell = Effect.fn("QuestionSnoozeTell.tell")(function* (input: QuestionSnoozeTellInput) {
    const { threadId, requestId } = input;
    const untilMs = Date.parse(input.until);
    if (!Number.isFinite(untilMs)) {
      return yield* failWith(input, "Invalid snooze time.");
    }

    const [context, thread] = yield* Effect.all([
      projections.getRuntimeResponseContext(threadId, requestId),
      getThreadWithoutLinks(projections, threadId),
    ]).pipe(Effect.catch((cause) => failWith(input, "Failed to load the question.", cause)));

    const runtimeRequest = context.request;
    if (runtimeRequest === undefined) {
      return yield* failWith(input, "This question was not found.");
    }
    if (runtimeRequest.status !== "pending") {
      return yield* failWith(input, "This question is no longer open.");
    }
    const turnItem = context.item;
    if (turnItem?.type !== "user_input_request") {
      return yield* failWith(input, "Only questions can be snoozed while telling the thread.");
    }
    const liveDriver =
      runtimeRequest.responseCapability.type === "live"
        ? Option.getOrNull(
            yield* providerSessions
              .get(runtimeRequest.responseCapability.providerSessionId)
              .pipe(Effect.orElseSucceed(() => Option.none())),
          )?.providerSession.driver
        : undefined;
    if (
      !canTellSnoozedRequest(liveDriver, {
        id: runtimeRequest.id,
        kind: runtimeRequest.kind,
        responseCapability: runtimeRequest.responseCapability,
        questions: turnItem.questions,
      })
    ) {
      return yield* failWith(input, "This question cannot be snoozed while telling the thread.");
    }

    if (runtimeRequest.responseCapability.type === "message") {
      const alreadyTold = snoozedTold(thread, requestId);
      const tag = snoozeTag(requestId, untilMs, input.choice, true);
      yield* engine
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`snooze-tell-tag:${requestId}:${input.choice}`),
          threadId,
          tag,
          tagged: true,
        })
        .pipe(Effect.catch((cause) => failWith(input, "Could not snooze the question.", cause)));

      if (!alreadyTold) {
        const preview = turnItem.questions
          .map((q) => questionPreview(q.question))
          .filter(Boolean)
          .join(" / ");
        const text = formatSnoozeTellMessage({
          untilMs,
          questionPreview: preview || undefined,
        });
        const dispatchMode = yield* chooseDispatchMode(threadId).pipe(
          Effect.orElseSucceed(() => ({ type: "queue_after_active" as const })),
        );
        yield* engine
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`snooze-tell:${requestId}`),
            threadId,
            messageId: MessageId.make(`snooze-tell:${requestId}`),
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "server",
            dispatchMode,
          })
          .pipe(
            Effect.catch((cause) =>
              failWith(input, "Could not notify the thread about the snoozed question.", cause),
            ),
          );
      }

      return { requestId };
    }

    // Blocking (`live`) question: create a non-blocking `ask-user:` card first, snooze it,
    // then unblock the tool call with the postponement notice so neither question nor answer is lost.
    const cardId = snoozeReplacementCardId(requestId);
    const existingCard = yield* projections
      .getRuntimeRequest(threadId, cardId)
      .pipe(Effect.catch((cause) => failWith(input, "Failed to check replacement card.", cause)));

    let createdCard = false;
    if (existingCard === undefined) {
      const { runs } = yield* getRecordsWithoutLinks(projections, threadId, ["runs"]).pipe(
        Effect.catch((cause) => failWith(input, "Failed to read the thread's runs.", cause)),
      );
      const run =
        runs.find((candidate) => candidate.id === context.node?.runId) ??
        runs.find((candidate) => candidate.status === "waiting" || candidate.status === "running");
      const now = yield* DateTime.now;
      const nodeId = NodeId.make(`node:${cardId}`);
      const providerTurnId = runtimeRequest.providerTurnId;
      const base = {
        threadId,
        ...(run === undefined ? {} : { runId: run.id }),
        nodeId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
      };
      const eventId = ids.allocate
        .event({ threadId })
        .pipe(Effect.catch((cause) => failWith(input, "Failed to allocate event id.", cause)));
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...base,
          id: yield* eventId,
          type: "node.updated",
          payload: {
            id: nodeId,
            threadId,
            runId: run?.id ?? null,
            parentNodeId: run?.rootNodeId ?? context.node?.parentNodeId ?? null,
            rootNodeId: run?.rootNodeId ?? context.node?.rootNodeId ?? nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: run?.providerThreadId ?? turnItem.providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            runtimeRequestId: cardId,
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
            id: TurnItemId.make(`turn-item:${cardId}`),
            threadId,
            runId: run?.id ?? null,
            nodeId,
            providerThreadId: run?.providerThreadId ?? turnItem.providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "waiting",
            title: turnItem.title,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId: cardId,
            questions: turnItem.questions,
            responseMode: "message",
          },
        },
        {
          ...base,
          id: yield* eventId,
          type: "runtime-request.updated",
          payload: {
            id: cardId,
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
      if (run !== undefined && run.activeAttemptId !== null) {
        const { committed } = yield* eventSink
          .writeIfRunCurrent({
            threadId,
            runId: run.id,
            activeAttemptId: run.activeAttemptId,
            expectedStatus: run.status,
            events,
          })
          .pipe(
            Effect.catch((cause) => failWith(input, "Failed to keep the question open.", cause)),
          );
        if (!committed) {
          return yield* failWith(input, "The thread's turn changed while snoozing the question.");
        }
      } else {
        yield* eventSink
          .write({ events })
          .pipe(
            Effect.catch((cause) => failWith(input, "Failed to keep the question open.", cause)),
          );
      }
      createdCard = true;
    }

    const tag = snoozeTag(cardId, untilMs, input.choice, true);
    const cleanup = Effect.gen(function* () {
      if (createdCard) {
        yield* engine
          .dispatch({
            type: "thread.user-input.dismiss",
            commandId: CommandId.make(`snooze-tell-rollback-dismiss:${cardId}:${input.choice}`),
            threadId,
            requestId: cardId,
          })
          .pipe(Effect.ignore);
      }
      yield* engine
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`snooze-tell-rollback-tag:${cardId}:${input.choice}`),
          threadId,
          tag,
          tagged: false,
        })
        .pipe(Effect.ignore);
    });

    yield* engine
      .dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`snooze-tell-tag:${cardId}:${input.choice}`),
        threadId,
        tag,
        tagged: true,
      })
      .pipe(
        Effect.tapError(() => cleanup),
        Effect.catch((cause) => failWith(input, "Could not snooze the question.", cause)),
      );

    const notice = formatSnoozeTellMessage({ untilMs });
    const answers = Object.fromEntries(turnItem.questions.map((q) => [q.id, notice]));
    yield* engine
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`snooze-tell-resolve:${requestId}`),
        threadId,
        requestId,
        decision: "accept",
        answers,
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.tapError(() => cleanup),
        Effect.catch((cause) =>
          failWith(input, "Could not unblock the thread with the snooze notice.", cause),
        ),
      );

    return { requestId: cardId };
  });

  return { tell };
});

export const layer = Layer.effect(QuestionSnoozeTell, make);
