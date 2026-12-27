/** Fork: one question, one card. */
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as Effect from "effect/Effect";

import type { OrchestratorV2 } from "./Orchestrator.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { withoutLinks } from "./ThreadWithoutLinksFork.ts";

const normal = (question: string) => question.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Codex can have a question tool of its own that does not wait either, and a model may use both.
 * The `ask_user` card stays, because only the user can answer it; the provider's copy goes,
 * whichever came first.
 */
export const dropRepeatedQuestion = Effect.fn("RepeatedQuestion.drop")(function* (
  engine: Pick<OrchestratorV2["Service"], "dispatch">,
  projections: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  event: OrchestrationV2DomainEvent,
) {
  if (
    event.type !== "runtime-request.updated" ||
    event.payload.status !== "pending" ||
    event.payload.kind !== "user_input" ||
    event.payload.responseCapability.type !== "message"
  ) {
    return;
  }
  const { threadId } = event;
  const { runtimeRequests, turnItems } = yield* projections.getThreadRecords(
    threadId,
    ["runtimeRequests", "turnItems"],
    {
      ...withoutLinks,
      runtimeRequestStatuses: ["pending"],
      turnItemTypes: ["user_input_request"],
      turnItemStatuses: ["waiting"],
    },
  );
  const open = runtimeRequests.flatMap((request) => {
    const item = turnItems.find(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === request.id,
    );
    return item?.type === "user_input_request" && request.responseCapability.type === "message"
      ? [{ id: request.id, questions: item.questions.map(({ question }) => normal(question)) }]
      : [];
  });
  const onCards = new Set(
    open.filter(({ id }) => isUserCardId(id)).flatMap(({ questions }) => questions),
  );
  for (const { id, questions } of open) {
    if (isUserCardId(id) || !questions.every((question) => onCards.has(question))) continue;
    yield* engine.dispatch({
      type: "thread.user-input.dismiss",
      commandId: CommandId.make(`server:repeated-question:${id}`),
      threadId,
      requestId: id,
    });
  }
});
