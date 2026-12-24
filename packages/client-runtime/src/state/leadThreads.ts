/** Fork: what a lead thread shows its user. See packages/shared/src/leadThreads.ts. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";
import { hasFeatureFlag } from "./server.ts";
import type { PendingThreadRequests, ThreadPendingUserInput } from "./threadRequests.ts";
import { subagentRequest } from "./threadShell.ts";

export type LeadChildState = "needs-you" | "working" | "failed" | "done";

export interface LeadChild {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly state: LeadChildState;
  /** The question the child asks, once its detail has loaded. */
  readonly question: ThreadPendingUserInput | null;
}

const EMPTY_CHILDREN: ReadonlyArray<LeadChild> = [];

export function leadChildState(thread: OrchestrationV2ThreadShell): LeadChildState {
  if (subagentRequest(thread) !== null) return "needs-you";
  if (thread.activeRunId !== null || thread.status === "queued") return "working";
  if ((thread.runningSubagentCount ?? 0) > 0) return "working";
  return thread.status === "failed" ? "failed" : "done";
}

const requestedAt = (thread: OrchestrationV2ThreadShell) =>
  DateTime.toEpochMillis(thread.pendingRuntimeRequest?.createdAt ?? thread.updatedAt);

/** The lead's own child threads. A provider's native subagents are part of the lead's hidden work. */
export function leadChildThreads(
  leadId: ThreadId,
  descendants: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return descendants.filter(
    (thread) =>
      thread.lineage.parentThreadId === leadId &&
      !isProviderNativeSubagentThread(thread) &&
      thread.archivedAt === null &&
      thread.deletedAt === null,
  );
}

const sameChild = (left: LeadChild, right: LeadChild | undefined) =>
  right !== undefined &&
  left.thread.threadId === right.thread.threadId &&
  left.title === right.title &&
  left.state === right.state &&
  left.question === right.question;

export function createLeadThreadAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly serverConfigsAtom: Atom.Atom<
      ReadonlyMap<EnvironmentId, Pick<ServerConfig, "featureFlags">>
    >;
    readonly snapshotAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
    readonly descendantSubagentsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
    readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  },
) {
  const enabledAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      hasFeatureFlag(get(input.serverConfigsAtom).get(environmentId), "leadThreads"),
    ),
  );

  // One set per environment, so a list of rows does not search the threads once per row.
  const leadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlySet<ThreadId> => {
      if (!get(enabledAtom(environmentId))) return new Set();
      const threads = get(input.snapshotAtom(environmentId))?.threads ?? [];
      return new Set(threads.filter(isLeadThread).map((thread) => thread.id));
    }).pipe(
      Atom.withEquality<ReadonlySet<ThreadId>>(
        (left, right) => left.size === right.size && [...left].every((id) => right.has(id)),
      ),
    ),
  );

  const isLeadFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => get(leadIdsAtom(ref.environmentId)).has(ref.threadId));
  });

  const childrenFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<LeadChild> => {
      if (!get(isLeadFamily(key))) return EMPTY_CHILDREN;
      return [...leadChildThreads(lead.threadId, get(input.descendantSubagentsAtom(lead)))]
        .sort((left, right) => requestedAt(left) - requestedAt(right))
        .map((shell) => {
          const thread = { environmentId: lead.environmentId, threadId: shell.id };
          const state = leadChildState(shell);
          // Only a child that asks something needs a detail subscription.
          const question =
            state === "needs-you" && shell.pendingRuntimeRequest?.kind === "user_input"
              ? (get(input.pendingRequestsAtom(thread))?.userInputs[0] ?? null)
              : null;
          return { thread, title: shell.title, state, question };
        });
    }).pipe(
      Atom.withEquality<ReadonlyArray<LeadChild>>(
        (left, right) =>
          left.length === right.length &&
          left.every((child, index) => sameChild(child, right[index])),
      ),
    );
  });

  const countsFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    // Sidebar rows read this, so it stays off the children's details.
    return Atom.make((get) => {
      const counts = { "needs-you": 0, working: 0, failed: 0, done: 0 };
      if (!get(isLeadFamily(key))) return counts;
      for (const shell of leadChildThreads(
        lead.threadId,
        get(input.descendantSubagentsAtom(lead)),
      )) {
        counts[leadChildState(shell)] += 1;
      }
      return counts;
    }).pipe(
      Atom.withEquality<Record<LeadChildState, number>>(
        (left, right) =>
          left["needs-you"] === right["needs-you"] &&
          left.working === right.working &&
          left.failed === right.failed &&
          left.done === right.done,
      ),
    );
  });

  return {
    enabledAtom,
    isLeadAtom: (ref: ScopedThreadRef) => isLeadFamily(threadKey(ref)),
    childrenAtom: (ref: ScopedThreadRef) => childrenFamily(threadKey(ref)),
    countsAtom: (ref: ScopedThreadRef) => countsFamily(threadKey(ref)),
    dispatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:lead-thread",
      tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    }),
  };
}

interface LeadTimelineEntry {
  readonly kind: string;
  readonly message?: {
    readonly role: string;
    readonly createdBy?: string | undefined;
  };
  readonly entry?: { readonly itemType?: string | undefined };
  readonly projectedItem?: { readonly item: { readonly type: string } } | undefined;
}

// Rows the agent addresses to the user, beside its sent messages.
const ADDRESSED_KINDS: ReadonlySet<string> = new Set([
  "sent-message",
  "html-render",
  "home-widget",
  "mcp-app",
  "proposed-plan",
]);
const ADDRESSED_ITEM_TYPES: ReadonlySet<string> = new Set([
  "user_input_request",
  "secret_request",
  "feedback_request",
  "handoff_request",
  "link_request",
]);

/**
 * A lead's timeline without its own work: the user's messages and what the lead addressed to them.
 * A turn that answers the user with nothing but a normal reply shows that reply once it ends, so a
 * model that forgets `send_to_user` is never silent.
 */
export function leadTimelineEntries<Entry extends LeadTimelineEntry>(
  entries: ReadonlyArray<Entry>,
  isWorking: boolean,
): ReadonlyArray<Entry> {
  const shown: Array<Entry> = [];
  let awaitingReply = false;
  let lastReply: Entry | null = null;
  const settleReply = () => {
    if (awaitingReply && lastReply !== null) shown.push(lastReply);
    awaitingReply = false;
    lastReply = null;
  };
  for (const entry of entries) {
    if (entry.kind === "message" && entry.message !== undefined) {
      const { role, createdBy } = entry.message;
      if (role === "assistant") {
        lastReply = entry;
      } else if (createdBy === undefined || createdBy === "user") {
        settleReply();
        shown.push(entry);
        awaitingReply = true;
      }
      continue;
    }
    const itemType = entry.projectedItem?.item.type ?? entry.entry?.itemType;
    if (itemType === "error") {
      shown.push(entry);
    } else if (
      ADDRESSED_KINDS.has(entry.kind) ||
      (itemType !== undefined && ADDRESSED_ITEM_TYPES.has(itemType))
    ) {
      shown.push(entry);
      awaitingReply = false;
      lastReply = null;
    }
  }
  if (!isWorking) settleReply();
  return shown;
}
