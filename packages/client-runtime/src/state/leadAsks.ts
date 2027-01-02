/**
 * Fork: who under a lead needs the user. The one place that decides it: the lead's status in a
 * thread list, the line below it, the lead's own bar and list, and its cards all read this.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type LeadAskKind, leadAskKind } from "@t3tools/shared/leadAskKind";
import { isLeadThread, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import type { PendingSubagentRequest } from "./models.ts";
import { snoozedRow } from "./questionSnooze.ts";
import { steadyPhaseAtom } from "./storedQuestions.ts";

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

/** A thread the user put under a lead names it by a tag, which holds no whole thread id. */
const ledKey = (tag: string) => `led:${tag}`;

/** A row as it asks now, or as it asks what the user put away. Null when it does not. */
type AskingRow = (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell | null;
const askedNow: AskingRow = (thread) => thread;

const MAX_MOVES = 16;

/**
 * The place of a thread and those it moved from. What works for it can name an older one until its
 * turn ends. Both ends have to say so, as any machine can claim that a thread came from elsewhere.
 */
function placesOf(
  at: ScopedThreadRef,
  threadAt: (ref: ScopedThreadRef) => OrchestrationV2ThreadShell | undefined,
): ReadonlyArray<ScopedThreadRef> {
  const places = [at];
  for (let place = at; places.length < MAX_MOVES;) {
    const from = threadAt(place)?.movedFrom;
    const handoff = from && threadAt(from)?.handoff;
    if (from === undefined || handoff?.state !== "departed") break;
    if (threadKey(handoff) !== threadKey(place)) break;
    places.push(from);
    place = from;
  }
  return places;
}

/** Everything under a lead that needs the user, however deep and on whichever connected machine. */
function leadAsks(
  lead: ScopedThreadRef,
  children: ChildrenByParent,
  isConnected: (environmentId: EnvironmentId) => boolean,
  rowOf: AskingRow,
  threadAt: (ref: ScopedThreadRef) => OrchestrationV2ThreadShell | undefined,
): ReadonlyArray<LeadAsk> {
  const asks: Array<LeadAsk> = [];
  const seen = new Set([threadKey(lead)]);
  const queue: Array<{
    readonly ref: ScopedThreadRef;
    readonly via: string | null;
    readonly pastLead: boolean;
    readonly depth: number;
  }> = [{ ref: lead, via: null, pastLead: false, depth: 0 }];
  for (const parent of queue) {
    const places = placesOf(parent.ref, threadAt);
    for (const tagged of [false, true]) {
      const under = places.flatMap(
        (place) => children.get(tagged ? ledKey(ledByTag(place.threadId)) : threadKey(place)) ?? [],
      );
      for (const { environmentId, thread } of under) {
        const ref = { environmentId, threadId: thread.id };
        const childKey = threadKey(ref);
        if (seen.has(childKey) || thread.archivedAt !== null || thread.deletedAt !== null) continue;
        // What another machine's thread asked may be over by now when this app cannot reach it.
        if (environmentId !== lead.environmentId && !isConnected(environmentId)) continue;
        seen.add(childKey);
        const via = parent.via ?? childKey;
        const pastLead = parent.pastLead || tagged;
        const depth = parent.depth + 1;
        queue.push({ ref, via, pastLead, depth });
        const row = rowOf(thread);
        const kind = row && leadAskKind(row);
        if (row !== null && kind !== null) {
          asks.push({ environmentId, thread: row, kind, via, pastLead, depth });
        }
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
  readonly threadIndexAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>;
  readonly environmentIds: (get: Atom.AtomContext) => Iterable<EnvironmentId>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
}) {
  const phaseAtom = steadyPhaseAtom(input.connectionPhaseAtom);
  // Threads stream updates all the time and rarely ask, so this keeps the tree unbuilt until then.
  const createAsks = (rowOf: AskingRow) => {
    const anyAsksAtom = Atom.make((get) => {
      for (const environmentId of input.environmentIds(get)) {
        const asks = (thread: OrchestrationV2ThreadShell) => {
          const row = rowOf(thread);
          return row !== null && leadAskKind(row) !== null;
        };
        if (get(input.environmentThreadsAtom(environmentId)).some(asks)) return true;
      }
      return false;
    });
    const asksOf = (get: Atom.AtomContext, lead: ScopedThreadRef) =>
      get(anyAsksAtom)
        ? leadAsks(
            lead,
            get(input.childrenByParentKeyAtom()),
            (environmentId) => get(phaseAtom(environmentId)) === "connected",
            rowOf,
            ({ environmentId, threadId }) =>
              get(input.threadIndexAtom(environmentId)).get(threadId),
          )
        : NO_ASKS;
    const family = Atom.family((environmentId: EnvironmentId) =>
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
    return { asksOf, atom: (lead: ScopedThreadRef) => family(lead.environmentId)(lead.threadId) };
  };
  const { asksOf, atom: asksAtom } = createAsks(askedNow);
  /** Follows a moved lead's confirmed continuation so its children stay listed under it. */
  const followedParent = (
    get: Atom.AtomContext,
    parent: ScopedThreadRef,
  ): ScopedThreadRef | undefined => {
    let current = parent;
    for (let steps = 0; steps < MAX_MOVES; steps++) {
      const shell = get(input.threadIndexAtom(current.environmentId)).get(current.threadId);
      if (shell === undefined || !isLeadThread(shell) || shell.handoff?.state !== "departed") {
        return steps === 0 ? undefined : current;
      }
      const next: ScopedThreadRef = {
        environmentId: shell.handoff.environmentId,
        threadId: shell.handoff.threadId,
      };
      const target = get(input.threadIndexAtom(next.environmentId)).get(next.threadId);
      if (target?.movedFrom === undefined || threadKey(target.movedFrom) !== threadKey(current)) {
        return steps === 0 ? undefined : current;
      }
      current = next;
    }
    return current;
  };
  return {
    asksAtom,
    followedParent,
    /** The same for what the user put away. Its rows ask only that. */
    snoozedAsksAtom: createAsks(snoozedRow).atom,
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
