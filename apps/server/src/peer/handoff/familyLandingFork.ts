/** Fork: the relatives a moved thread arrives with, written together with the thread. */
import { type EnvironmentId, EventId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FamilyThread } from "@t3tools/contracts/familyLinksFork";
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import type { MovedThreadState } from "@t3tools/contracts/threadMoveFork";
import { isLedByTag, ledByTag, wasLedByTag } from "@t3tools/shared/leadThreads";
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
    linkOrigin,
    taggedHere,
    confirmsMove,
  }: {
    readonly from: FamilyThread;
    readonly here: EnvironmentId;
    readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
    /** The threads here that a lead's tag can name, as it holds only the end of an id. */
    readonly taggedHere: (tag: string) => Effect.Effect<ReadonlyArray<ThreadId>>;
    /** Whether the machine `from` names says itself that this thread is on its way here. */
    readonly confirmsMove: ((as: ThreadId) => Effect.Effect<boolean>) | undefined;
  },
) {
  const parent = family?.parent ?? null;
  const fenced = linkOrigin !== undefined && linkOriginIsFenced(linkOrigin);
  const tag = family?.leadTag != null && isLedByTag(family.leadTag) ? family.leadTag : null;
  const parentHere =
    parent?.environmentId === here
      ? parent.threadId
      : tag === null
        ? undefined
        : (yield* taggedHere(tag))[0];
  const known =
    parentHere === undefined
      ? undefined
      : yield* threads
          .getThreadRecords(parentHere, ["subagents"])
          .pipe(Effect.orElseSucceed(() => undefined));
  const records = (known?.subagents ?? []).filter((task) => {
    const child = childOf(task, here);
    return child?.environmentId === from.environmentId && child.threadId === from.threadId;
  });
  const record = records.findLast(({ result }) => result === null) ?? records.at(-1);
  // A parent here has to know the thread that comes, and the thread has to be the one it says it
  // is. Otherwise any machine could put a thread under one of the user's, or take a child's place.
  const isTrue =
    parentHere === undefined ||
    !fenced ||
    (record !== undefined &&
      (known?.thread.linkOrigin?.sessionId === linkOrigin?.sessionId ||
        (confirmsMove !== undefined && (yield* confirmsMove(parentHere)))));
  const thread: Partial<OrchestrationV2AppThread> =
    parent === null || !isTrue
      ? {}
      : record !== undefined && tag === null && parentHere !== undefined
        ? {
            forkedFrom: { type: "node", nodeId: record.id },
            lineage: {
              parentThreadId: parentHere,
              relationshipToParent: "subagent",
              rootThreadId: parentHere,
            },
          }
        : { delegatedFrom: parent };
  const unconfirmed =
    tag ?? (record === undefined || parentHere === undefined ? null : ledByTag(parentHere));
  return {
    thread,
    // Not cut off without a word: an app of the user that knows both can put it back.
    tags: isTrue
      ? tag === null
        ? []
        : [tag]
      : unconfirmed === null
        ? []
        : [wasLedByTag(unconfirmed)],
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
            ...(task.remoteChild === undefined
              ? {}
              : {
                  // What is open is followed by the old copy. Nothing that arrives may make this
                  // machine follow or stop a thread elsewhere with its own links.
                  remoteChild: {
                    ...task.remoteChild,
                    ...(task.result === null ? { relayed: true } : { stoppedThere: true }),
                  },
                }),
          },
        };
      }),
  };
});
