/**
 * Fork: what changes in a thread's own records when its parent or a child of it moved to another
 * machine. The orchestrator runs it under the thread's lock, so no turn can start in between.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FamilyChange, FamilyThread } from "@t3tools/contracts/familyLinksFork";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isLedByTag, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import type * as DateTime from "effect/DateTime";

type Family = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "tags">;
type Event = Omit<OrchestrationV2DomainEvent, "id">;

const same = (left: FamilyThread, right: FamilyThread) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

/** The thread this one works for, wherever it is. */
export const parentOf = (thread: Family, here: EnvironmentId): FamilyThread | null => {
  const { parentThreadId, relationshipToParent } = thread.lineage;
  if (relationshipToParent === "subagent" && parentThreadId !== null)
    return { environmentId: here, threadId: parentThreadId };
  if (thread.delegatedFrom == null) return null;
  const { environmentId, threadId } = thread.delegatedFrom;
  return { environmentId, threadId };
};

/** Whether `parent` is this thread's. A lead's tag names it without its machine. */
export const isChildOf = (thread: Family, parent: FamilyThread, here: EnvironmentId): boolean => {
  const current = parentOf(thread, here);
  return current === null
    ? ledByTagOf(thread) === ledByTag(parent.threadId)
    : same(current, parent);
};

/** Where the thread of a task is. Null for work inside the provider, which has none. */
export const childOf = (
  task: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild" | "origin">,
  here: EnvironmentId,
): FamilyThread | null =>
  task.origin !== "app_owned"
    ? null
    : task.childThreadId !== null
      ? { environmentId: here, threadId: task.childThreadId }
      : task.remoteChild === undefined
        ? null
        : { environmentId: task.remoteChild.environmentId, threadId: task.remoteChild.threadId };

export const withoutFamily = <Thread extends OrchestrationV2AppThread>(thread: Thread): Thread => {
  const { delegatedFrom: _parent, ...rest } = thread;
  return {
    ...rest,
    ...(thread.tags === undefined ? {} : { tags: thread.tags.filter((tag) => !isLedByTag(tag)) }),
    lineage:
      thread.lineage.relationshipToParent === "subagent"
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: thread.id }
        : thread.lineage,
  } as unknown as Thread;
};

type Parent = Extract<FamilyChange, { type: "parent" }>["to"];

/** The thread under `parent`, in the way it was under its parent before. */
export const withParent = <Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  parent: Parent,
  taskId: OrchestrationV2Subagent["id"] | undefined,
  here: EnvironmentId,
): Thread => {
  const led = ledByTagOf(thread) !== null;
  const isTask = thread.lineage.relationshipToParent === "subagent" || !led;
  const wasNamed = parentOf(thread, here) !== null;
  const free = withoutFamily(thread);
  const tagged = led ? { ...free, tags: [...(free.tags ?? []), ledByTag(parent.threadId)] } : free;
  // A lead under a lead has only the tag, or it would leave the list.
  if (!wasNamed) return tagged;
  if (parent.environmentId === here && isTask && taskId !== undefined)
    return {
      ...tagged,
      forkedFrom: { type: "node", nodeId: taskId },
      lineage: {
        parentThreadId: parent.threadId,
        relationshipToParent: "subagent",
        rootThreadId: parent.threadId,
      },
    };
  const { environmentId, threadId, title } = parent;
  return { ...tagged, delegatedFrom: { environmentId, threadId, title } };
};

export interface FamilyRecords {
  readonly thread: OrchestrationV2AppThread;
  /** Runs that are at work or waiting. */
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

/** The events of a change, or why it has to wait. No events: nothing left to change. */
export const familyUpdate = (
  { thread, runs, subagents, turnItems }: FamilyRecords,
  change: FamilyChange,
  here: EnvironmentId,
  now: DateTime.Utc,
): ReadonlyArray<Event> | "working" => {
  const threadEvent = (payload: OrchestrationV2AppThread): Event =>
    ({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: { ...payload, updatedAt: now },
    }) as Event;
  const taskEvents = (
    task: OrchestrationV2Subagent,
    next: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
  ): ReadonlyArray<Event> => {
    const { remoteChild: _before, ...rest } = task;
    const common = {
      threadId: thread.id,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
    };
    return [
      { ...common, type: "subagent.updated", payload: { ...rest, ...next, updatedAt: now } },
      ...turnItems.flatMap((item) => {
        if (item.type !== "subagent" || item.subagentId !== task.id) return [];
        const { remoteChild: _there, ...shown } = item;
        return [
          { ...common, type: "turn-item.updated", payload: { ...shown, ...next, updatedAt: now } },
        ];
      }),
    ] as ReadonlyArray<Event>;
  };

  switch (change.type) {
    case "detach":
      return parentOf(thread, here) === null && ledByTagOf(thread) === null
        ? []
        : [threadEvent(withoutFamily(thread))];
    case "parent": {
      if (!isChildOf(thread, change.from, here)) return [];
      // What it is at work on belongs to the parent it had when it began.
      if (runs.length > 0) return "working";
      return [threadEvent(withParent(thread, change.to, change.taskId, here))];
    }
    case "child":
      return subagents.flatMap((task) => {
        const child = childOf(task, here);
        if (child === null || !same(child, change.from)) return [];
        const { environmentId, threadId, label } = change.to;
        // The old copy of this thread still follows an open one, wherever its child is.
        const relayed = task.remoteChild?.relayed === true && task.result === null;
        if (environmentId === here && !relayed)
          return taskEvents(task, { childThreadId: threadId, remoteChild: undefined });
        const { runId, waits: _waits, ...before } = task.remoteChild ?? { runId: undefined };
        return taskEvents(task, {
          childThreadId: null,
          remoteChild: {
            ...before,
            environmentId,
            threadId,
            label,
            // The run it named stayed behind. What waited there runs as a new one.
            ...(runId === undefined || task.result === null ? {} : { runId }),
          },
        });
      });
    case "waits":
      return subagents.flatMap((task) => {
        const child = childOf(task, here);
        const said = child && change.waits.find((one) => same(one.child, child));
        if (!said || task.remoteChild === undefined) return [];
        const { waits, ...remoteChild } = task.remoteChild;
        const { wait } = said;
        if (wait?.reason === waits?.reason && wait?.machine === waits?.machine) return [];
        return taskEvents(task, {
          childThreadId: null,
          remoteChild: { ...remoteChild, ...(wait === null ? {} : { waits: wait }) },
        });
      });
  }
};
