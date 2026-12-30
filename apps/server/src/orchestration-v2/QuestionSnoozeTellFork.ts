/**
 * Fork: snoozes a non-blocking question and tells the thread to carry on without the user.
 * Dispatches the durable message before setting the `.t` tag so "Thread told" is never shown
 * unless the message was committed, and a retry after a crash deduplicates via `commandId`.
 */
import {
  CommandId,
  MessageId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { SourceRef } from "@t3tools/contracts/identity";
import { QuestionSnoozeTellError } from "@t3tools/contracts/leadThreadRpc";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import {
  canTellSnoozedRequest,
  formatSnoozeTellMessage,
  snoozedTold,
  snoozeTag,
  snoozeTellMessageId,
} from "@t3tools/shared/questionSnooze";
import { questionPreview } from "@t3tools/shared/userCards";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

export interface QuestionSnoozeTellInput {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly until: string;
  readonly choice: string;
  readonly source?: SourceRef;
}

export class QuestionSnoozeTell extends Context.Service<
  QuestionSnoozeTell,
  {
    readonly tell: (
      input: QuestionSnoozeTellInput,
    ) => Effect.Effect<{ readonly requestId: RuntimeRequestId }, QuestionSnoozeTellError>;
  }
>()("t3/orchestration-v2/QuestionSnoozeTellFork/QuestionSnoozeTell") {}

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
    if (!canTellSnoozedRequest(runtimeRequest)) {
      return yield* failWith(input, "This question cannot be snoozed while telling the thread.");
    }

    // Dispatch the durable message first: if it fails, no `.t` tag is written and the user can retry.
    if (!snoozedTold(thread, requestId)) {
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
          messageId: MessageId.make(snoozeTellMessageId(requestId)),
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          ...(input.source === undefined ? {} : { source: input.source }),
          dispatchMode,
        })
        .pipe(
          Effect.catch((cause) =>
            failWith(input, "Could not notify the thread about the snoozed question.", cause),
          ),
        );
    }

    const tag = snoozeTag(requestId, untilMs, input.choice, true);
    yield* engine
      .dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`snooze-tell-tag:${requestId}:${input.choice}`),
        threadId,
        tag,
        tagged: true,
        ...(input.source === undefined ? {} : { source: input.source }),
      })
      .pipe(Effect.catch((cause) => failWith(input, "Could not snooze the question.", cause)));

    return { requestId };
  });

  return { tell };
});

export const layer = Layer.effect(QuestionSnoozeTell, make);
