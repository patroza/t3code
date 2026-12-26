/**
 * Fork: who under a lead needs the user. The one place that decides it: the lead's status in a
 * thread list, the line below it, the lead's own bar and list, and its cards all read this.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { requestOutlivesRun } from "@t3tools/shared/agentAwareness";
import { isLeadThread, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import type { PendingSubagentRequest } from "./models.ts";

/** "action" is a wait only the user can end that has no card, such as a sign-in in a browser. */
export type LeadAskKind = "question" | "approval" | "action";

export interface LeadAsk {
  readonly environmentId: EnvironmentId;
  readonly thread: OrchestrationV2ThreadShell;
  readonly kind: LeadAskKind;
  /** The lead's own thread it came through: itself, or the one it works for. */
  readonly via: string;
  /** Upstream's approval cards do not reach a lead that was put under this one. */
  readonly pastLead: boolean;
  /** Steps from the lead, so that of two leads the nearest one can claim it. */
  readonly depth: number;
}

type ChildrenByParent = ReadonlyMap<
  string,
  ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly thread: OrchestrationV2ThreadShell;
  }>
>;

const isAtWork = ({ activityRunStatus, status }: OrchestrationV2ThreadShell) =>
  activityRunStatus != null || status === "running" || status === "waiting";

/** What a thread needs from the user, from its list row alone. */
export function leadAskKind(thread: OrchestrationV2ThreadShell): LeadAskKind | null {
  if (isProviderNativeSubagentThread(thread)) return null;
  const request = thread.pendingRuntimeRequest;
  if (
    request !== null &&
    request.kind !== "auth_refresh" &&
    (isAtWork(thread) ||
      thread.activeRunId !== null ||
      requestOutlivesRun(thread) ||
      thread.lineage.sideChat === true ||
      // Asked without waiting, or left over from a restart: the turn is over, the question is not.
      request.blocking === false)
  ) {
    return request.kind === "user_input" ? "question" : "approval";
  }
  return backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []) ? "action" : null;
}

/** A thread the user put under a lead names it by a tag, which holds no whole thread id. */
const ledKey = (tag: string) => `led:${tag}`;

/** Everything under a lead that needs the user, however deep and on whichever connected machine. */
function leadAsks(
  lead: ScopedThreadRef,
  children: ChildrenByParent,
  isConnected: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<LeadAsk> {
  const asks: Array<LeadAsk> = [];
  const seen = new Set([threadKey(lead)]);
  const queue: Array<{
    readonly key: string;
    readonly threadId: ThreadId;
    readonly via: string | null;
    readonly pastLead: boolean;
    readonly depth: number;
  }> = [{ key: threadKey(lead), threadId: lead.threadId, via: null, pastLead: false, depth: 0 }];
  for (const parent of queue) {
    for (const tagged of [false, true]) {
      const key = tagged ? ledKey(ledByTag(parent.threadId)) : parent.key;
      for (const { environmentId, thread } of children.get(key) ?? []) {
        const childKey = threadKey({ environmentId, threadId: thread.id });
        if (seen.has(childKey) || thread.archivedAt !== null || thread.deletedAt !== null) continue;
        // What another machine's thread asked may be over by now when this app cannot reach it.
        if (environmentId !== lead.environmentId && !isConnected(environmentId)) continue;
        seen.add(childKey);
        const via = parent.via ?? childKey;
        const pastLead = parent.pastLead || tagged;
        const depth = parent.depth + 1;
        queue.push({ key: childKey, threadId: thread.id, via, pastLead, depth });
        const kind = leadAskKind(thread);
        if (kind !== null) asks.push({ environmentId, thread, kind, via, pastLead, depth });
      }
    }
  }
  return asks;
}

const NO_ASKS: ReadonlyArray<LeadAsk> = [];

/** threadShell.ts's hook: what it knows of every environment's threads, read lazily. */
export function createLeadAsks(input: {
  readonly childrenByParentKeyAtom: () => Atom.Atom<ChildrenByParent>;
  readonly environmentThreadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly environmentIds: (get: Atom.AtomContext) => Iterable<EnvironmentId>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
}) {
  // Threads stream updates all the time and rarely ask, so this keeps the tree unbuilt until then.
  const anyAsksAtom = Atom.make((get) => {
    for (const environmentId of input.environmentIds(get)) {
      if (
        get(input.environmentThreadsAtom(environmentId)).some(
          (thread) => leadAskKind(thread) !== null,
        )
      ) {
        return true;
      }
    }
    return false;
  });
  const asksOf = (get: Atom.AtomContext, lead: ScopedThreadRef) =>
    get(anyAsksAtom)
      ? leadAsks(
          lead,
          get(input.childrenByParentKeyAtom()),
          (environmentId) => get(input.connectionPhaseAtom(environmentId)) === "connected",
        )
      : NO_ASKS;
  const asksFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((threadId: ThreadId) =>
      Atom.make((get) => asksOf(get, { environmentId, threadId })).pipe(
        Atom.withEquality<ReadonlyArray<LeadAsk>>(
          (left, right) =>
            left.length === right.length &&
            left.every(
              (ask, index) =>
                ask.thread === right[index]!.thread &&
                ask.kind === right[index]!.kind &&
                ask.via === right[index]!.via &&
                ask.depth === right[index]!.depth,
            ),
        ),
      ),
    ),
  );
  return {
    asksAtom: (lead: ScopedThreadRef) => asksFamily(lead.environmentId)(lead.threadId),
    /** Adds the threads the user put under a lead to the tree, under the key `leadAsks` reads. */
    addLed: (
      children: Map<
        string,
        Array<{
          readonly environmentId: EnvironmentId;
          readonly thread: OrchestrationV2ThreadShell;
        }>
      >,
      environmentId: EnvironmentId,
      thread: OrchestrationV2ThreadShell,
    ) => {
      const tag = ledByTagOf(thread);
      if (tag === null) return;
      const led = children.get(ledKey(tag));
      if (led === undefined) children.set(ledKey(tag), [{ environmentId, thread }]);
      else led.push({ environmentId, thread });
    },
    /**
     * The status of a lead's row. Upstream leaves a child's question to a parent that is at work,
     * but a lead never answers for the user, and its cards show it all the same.
     */
    rollUp: <Request>(
      get: Atom.AtomContext,
      environmentId: EnvironmentId,
      requests: ReadonlyMap<ThreadId, Request>,
    ): ReadonlyMap<ThreadId, Request | PendingSubagentRequest> => {
      let next: Map<ThreadId, Request | PendingSubagentRequest> | undefined;
      for (const thread of get(input.environmentThreadsAtom(environmentId))) {
        if (!isLeadThread(thread)) continue;
        const asks = asksOf(get, { environmentId, threadId: thread.id });
        if (asks.length > 0) {
          (next ??= new Map(requests)).set(
            thread.id,
            asks.some(({ kind }) => kind === "approval") ? "approval" : "user_input",
          );
        } else if (requests.has(thread.id)) {
          (next ??= new Map(requests)).delete(thread.id);
        }
      }
      return next ?? requests;
    },
  };
}
