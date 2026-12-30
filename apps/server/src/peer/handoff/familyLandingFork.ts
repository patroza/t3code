/** Fork: the relatives a moved thread arrives with, written together with the thread. */
import { type EnvironmentId, EventId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FamilyThread } from "@t3tools/contracts/familyLinksFork";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { MovedThreadState } from "@t3tools/contracts/threadMoveFork";
import { isLedByTag } from "@t3tools/shared/leadThreads";
import { movedTaskId } from "@t3tools/shared/movedThread";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { childOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import type { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";

export const landFamily = Effect.fn("FamilyLinks.land")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  family: MovedThreadState["family"],
  {
    from,
    here,
    fenced,
  }: { readonly from: FamilyThread; readonly here: EnvironmentId; readonly fenced: boolean },
) {
  const parent = family?.parent ?? null;
  // A parent here has to know the thread that comes, or any machine could name one.
  const records =
    parent?.environmentId !== here
      ? []
      : (yield* threads
          .getThreadRecords(parent.threadId, ["subagents"])
          .pipe(Effect.orElseSucceed(() => ({ subagents: [] })))).subagents.filter((task) => {
          const child = childOf(task, here);
          return child?.environmentId === from.environmentId && child.threadId === from.threadId;
        });
  const record = records.findLast(({ result }) => result === null) ?? records.at(-1);
  const isLed = family?.leadTag != null && isLedByTag(family.leadTag);
  const isTrue = parent?.environmentId !== here || record !== undefined || !fenced;
  const thread: Partial<OrchestrationV2AppThread> =
    parent === null || !isTrue
      ? {}
      : record !== undefined && !isLed
        ? {
            forkedFrom: { type: "node", nodeId: record.id },
            lineage: {
              parentThreadId: parent.threadId,
              relationshipToParent: "subagent",
              rootThreadId: parent.threadId,
            },
          }
        : { delegatedFrom: parent };
  return {
    thread,
    tags: isLed && isTrue ? [family.leadTag] : [],
    events: (occurredAt: DateTime.Utc): ReadonlyArray<OrchestrationV2DomainEvent> =>
      (family?.tasks ?? []).map((task) => {
        const id = NodeId.make(movedTaskId(threadId, task.id));
        return {
          id: EventId.make(`thread-arrival:v1:task:${id}`),
          type: "subagent.updated",
          threadId,
          nodeId: id,
          driver: task.driver,
          occurredAt,
          // The run it belongs to stayed behind, and so did everything the provider knew of it.
          payload: {
            ...task,
            id,
            threadId,
            runId: null,
            parentNodeId: id,
            origin: "app_owned",
            createdBy: "agent",
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
          },
        };
      }),
  };
});
