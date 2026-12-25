/** Fork: what a lead thread shows its user. See packages/shared/src/leadThreads.ts. */
import { CommandId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { isLeadThread, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import {
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { createEnvironmentRpcCommand, runAtomCommand } from "./runtime.ts";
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

/** What a lead's list row says: its threads that need the user first, then those at work. */
export function leadStatus(
  counts: Record<LeadChildState, number>,
  leadWorking: boolean,
): { readonly needsYou: boolean; readonly label: Msg | string } {
  const { "needs-you": needsYou, working } = counts;
  if (needsYou > 0) {
    return {
      needsYou: true,
      label:
        needsYou === 1 ? msg("1 thread needs you") : msg`${{ count: needsYou }} threads need you`,
    };
  }
  return {
    needsYou: false,
    label:
      working === 1
        ? msg("1 thread working")
        : working > 1
          ? msg`${{ count: working }} threads working`
          : leadWorking
            ? msg("Working")
            : msg("No threads working"),
  };
}

export const leadThreadCountLabel = (count: number): Msg | string =>
  count === 0 ? msg("No threads yet") : count === 1 ? msg("1 thread") : msg`${{ count }} threads`;

export const LEAD_CHILD_GROUPS: ReadonlyArray<{
  readonly state: LeadChildState;
  readonly label: Msg | string;
}> = [
  { state: "needs-you", label: msg("Needs you") },
  { state: "working", label: msg("Working") },
  { state: "failed", label: msg("Failed") },
  { state: "done", label: msg("Done") },
];

export type AskingLeadChild = LeadChild & { readonly question: ThreadPendingUserInput };

/** The question a lead shows, with the request ids its pager steps to. */
export function leadQuestionPage(
  children: ReadonlyArray<LeadChild>,
  selectedRequestId: string | null,
) {
  const asking = children.filter((child): child is AskingLeadChild => child.question !== null);
  if (asking.length === 0) return null;
  const index = Math.max(
    0,
    asking.findIndex((child) => child.question.requestId === selectedRequestId),
  );
  const at = (offset: number) =>
    asking[(index + offset + asking.length) % asking.length]!.question.requestId;
  return {
    child: asking[index]!,
    position: index + 1,
    count: asking.length,
    previousId: at(-1),
    nextId: at(1),
  };
}

const leadTagCommand = (input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly tagged: boolean;
}) =>
  ({
    type: "thread.tag.set",
    commandId: input.commandId,
    threadId: input.threadId,
    tag: LEAD_THREAD_TAG,
    tagged: input.tagged,
  }) satisfies OrchestrationV2Command;

const leadCreateCommand = (
  input: Pick<
    Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    "commandId" | "threadId" | "projectId" | "modelSelection" | "runtimeMode"
  > & { readonly creationSource: OrchestrationV2CreationSource },
) =>
  ({
    type: "thread.create",
    commandId: input.commandId,
    createdBy: "user",
    creationSource: input.creationSource,
    threadId: input.threadId,
    projectId: input.projectId,
    // Upstream names a thread after its first message only while it still has this exact title.
    // oxlint-disable-next-line t3code/no-untranslated-copy -- a stored sentinel, replaced before the user reads it
    title: "New thread",
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  }) satisfies OrchestrationV2Command;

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

  // Until the app reloads: whether the user asked to see this lead's own work.
  const workShownFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

  // "all" leaves the timeline alone; the others hide the lead's work, by whether a turn runs.
  const viewFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): "all" | "idle" | "working" => {
      if (!get(isLeadFamily(key)) || get(workShownFamily(key))) return "all";
      const thread = get(input.snapshotAtom(ref.environmentId))?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      );
      return thread !== undefined && thread.activeRunId !== null ? "working" : "idle";
    });
  });

  const dispatch = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:lead-thread",
    tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  });

  const setLead = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    tagged: boolean,
    newId: () => string,
  ) =>
    runAtomCommand(
      registry,
      dispatch,
      {
        environmentId: ref.environmentId,
        input: leadTagCommand({
          commandId: CommandId.make(newId()),
          threadId: ref.threadId,
          tagged,
        }),
      },
      { reportFailure: false },
    );

  /** Tagged before its first message, so the first turn already gets the lead rules. */
  const createLead = async (
    registry: AtomRegistry.AtomRegistry,
    input: Omit<Parameters<typeof leadCreateCommand>[0], "commandId" | "threadId"> & {
      readonly environmentId: EnvironmentId;
    },
    newId: () => string,
  ) => {
    const { environmentId, ...create } = input;
    const ref: ScopedThreadRef = { environmentId, threadId: ThreadId.make(newId()) };
    const created = await runAtomCommand(
      registry,
      dispatch,
      {
        environmentId,
        input: leadCreateCommand({
          ...create,
          commandId: CommandId.make(newId()),
          threadId: ref.threadId,
        }),
      },
      { reportFailure: false },
    );
    const result = created._tag === "Failure" ? created : await setLead(registry, ref, true, newId);
    return { ref, result };
  };

  return {
    enabledAtom,
    setLead,
    createLead,
    workShownAtom: (ref: ScopedThreadRef) => workShownFamily(threadKey(ref)),
    viewAtom: (ref: ScopedThreadRef) => viewFamily(threadKey(ref)),
    isLeadAtom: (ref: ScopedThreadRef) => isLeadFamily(threadKey(ref)),
    childrenAtom: (ref: ScopedThreadRef) => childrenFamily(threadKey(ref)),
    countsAtom: (ref: ScopedThreadRef) => countsFamily(threadKey(ref)),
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
  "proposed_plan",
  "user_input_request",
  "secret_request",
  "feedback_request",
  "handoff_request",
  "link_request",
]);

type LeadRowKind = "user" | "reply" | "addressed" | "notice" | "hidden";

/**
 * A lead's rows without its own work: the user's messages and what the lead addressed to them.
 * A turn that answers the user with nothing but a normal reply shows that reply once it ends, so a
 * model that forgets `send_to_user` is never silent.
 */
function leadRows<Row>(
  rows: ReadonlyArray<Row>,
  isWorking: boolean,
  kindOf: (row: Row) => LeadRowKind,
): ReadonlyArray<Row> {
  const shown: Array<Row> = [];
  let awaitingReply = false;
  let lastReply: { readonly row: Row } | null = null;
  const settleReply = () => {
    if (awaitingReply && lastReply !== null) shown.push(lastReply.row);
    awaitingReply = false;
    lastReply = null;
  };
  for (const row of rows) {
    const kind = kindOf(row);
    if (kind === "reply") {
      lastReply = { row };
    } else if (kind === "user") {
      settleReply();
      shown.push(row);
      awaitingReply = true;
    } else if (kind === "notice") {
      shown.push(row);
    } else if (kind === "addressed") {
      shown.push(row);
      awaitingReply = false;
      lastReply = null;
    }
  }
  if (!isWorking) settleReply();
  return shown;
}

const fromUser = (createdBy: string | undefined): LeadRowKind =>
  createdBy === undefined || createdBy === "user" ? "user" : "hidden";

const itemTypeKind = (type: string | undefined): LeadRowKind =>
  type === "error"
    ? "notice"
    : type !== undefined && ADDRESSED_ITEM_TYPES.has(type)
      ? "addressed"
      : "hidden";

/** The web timeline, which filters its derived entries. */
export const leadTimelineEntries = <Entry extends LeadTimelineEntry>(
  entries: ReadonlyArray<Entry>,
  isWorking: boolean,
): ReadonlyArray<Entry> =>
  leadRows(entries, isWorking, (entry) => {
    if (entry.kind === "message" && entry.message !== undefined) {
      return entry.message.role === "assistant" ? "reply" : fromUser(entry.message.createdBy);
    }
    if (ADDRESSED_KINDS.has(entry.kind)) return "addressed";
    return itemTypeKind(entry.projectedItem?.item.type ?? entry.entry?.itemType);
  });

/** The mobile feeds, which are built from turn items. */
export const leadTurnItems = (
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  isWorking: boolean,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> =>
  leadRows(rows, isWorking, ({ item }) => {
    if (item.type === "assistant_message") return "reply";
    if (item.type === "user_message") return fromUser(item.createdBy);
    if (item.type !== "dynamic_tool") return itemTypeKind(item.type);
    return item.status === "completed" &&
      (sentMessageFromToolItem(item) !== undefined ||
        htmlRenderFromToolItem(item) !== undefined ||
        homeWidgetIdFromToolItem(item) !== undefined ||
        mcpAppFromToolItem(item) !== undefined)
      ? "addressed"
      : "hidden";
  });
