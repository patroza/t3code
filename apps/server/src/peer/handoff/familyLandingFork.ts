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

/**
 * Whether this thread came here itself over that link, and the user has not taken it over since. The
 * machine behind the link gave it to this one, so it may add to it, and to nothing else.
 */
export const arrivedOver = (
  thread: Pick<OrchestrationV2AppThread, "linkOrigin" | "movedFrom">,
  linkOrigin: Pick<OrchestrationV2LinkOrigin, "sessionId"> | undefined,
): boolean =>
  linkOrigin !== undefined &&
  thread.movedFrom !== undefined &&
  thread.linkOrigin?.sessionId === linkOrigin.sessionId &&
  thread.linkOrigin.adopted !== true;

export const landFamily = Effect.fn("FamilyLinks.land")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  family: MovedThreadState["family"],
  {
    from,
    isLead,
    here,
    linkOrigin,
    taggedHere,
    confirmsMove,
  }: {
    readonly from: FamilyThread;
    /** The lead tags of a subagent do not count, so a lead does not become one. */
    readonly isLead: boolean;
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
  /** What the lead here knows of the thread that comes, and whether that makes it its child. */
  const underLead = Effect.fnUntraced(function* (leadId: ThreadId) {
    const known = yield* threads
      .getThreadRecords(leadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => undefined));
    const records = (known?.subagents ?? []).filter((task) => {
      const child = childOf(task, here);
      return child?.environmentId === from.environmentId && child.threadId === from.threadId;
    });
    const open = records.filter(({ result }) => result === null);
    const record = open.at(-1) ?? records.at(-1);
    // A lead here has to know the thread that comes, and the thread has to be the one it says it
    // is, unless both came over this link. Otherwise any machine could put a thread under one of
    // the user's leads, or take a child's place.
    const isTrue =
      !fenced ||
      (known !== undefined && arrivedOver(known.thread, linkOrigin)) ||
      (record !== undefined && confirmsMove !== undefined && (yield* confirmsMove(leadId)));
    return { record, open, isTrue };
  });
  const parentHere = parent?.environmentId === here ? parent.threadId : undefined;
  const underParent = parentHere === undefined ? undefined : yield* underLead(parentHere);
  // The tag can name another lead than the parent, so each is checked for itself.
  const tagged = tag === null ? [] : yield* taggedHere(tag);
  const isTagTrue = (yield* Effect.forEach(tagged, underLead)).every(({ isTrue }) => isTrue);
  const isParentTrue = underParent?.isTrue !== false;
  const record = underParent?.record;
  const thread: Partial<OrchestrationV2AppThread> =
    parent === null || !isParentTrue
      ? {}
      : record !== undefined && tag === null && !isLead && parentHere !== undefined
        ? {
            forkedFrom: { type: "node", nodeId: record.id },
            lineage: {
              parentThreadId: parentHere,
              relationshipToParent: "subagent",
              rootThreadId: parentHere,
            },
          }
        : {
            delegatedFrom: parent,
            // So that it reports to the parent here like a subagent does (`asReporting`).
            ...(record !== undefined && parentHere !== undefined
              ? { forkedFrom: { type: "node", nodeId: record.id } }
              : {}),
          };
  const unconfirmed =
    tag ??
    (isParentTrue || record === undefined || parentHere === undefined
      ? null
      : ledByTag(parentHere));
  const place = family?.place;
  return {
    thread:
      place === undefined
        ? thread
        : {
            ...thread,
            // Over a limited link it must not name a lead here that the way out would lead to.
            leadPlace: { ...place, of: threadId, ...(fenced ? { leads: [] } : {}) },
          },
    /** The parent's tasks that wait in the thread. An old copy of the parent follows the others. */
    waiting: (isParentTrue ? (underParent?.open ?? []) : []).flatMap(({ id, remoteChild }) =>
      remoteChild?.runId === undefined || remoteChild.relayed === true
        ? []
        : [{ taskId: id, runId: remoteChild.runId }],
    ),
    // Not cut off without a word: an app of the user that knows both can put it back.
    tags:
      unconfirmed === null
        ? []
        : [tag !== null && isTagTrue && isParentTrue ? tag : wasLedByTag(unconfirmed)],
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
