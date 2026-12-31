/** Fork: the threads under a thread, on every machine this app knows, and which of them can move. */
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  FamilyMoveChoice,
  FamilyMoveElsewhere,
  FamilyMoveInspected,
  FamilyMoveObstacle,
} from "@t3tools/contracts/familyMoveRpc";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  familyPointer,
  formerLedByTagOf,
  isLeadThread,
  ledByTag,
  ledByTagOf,
} from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import { msg, type Msg } from "gt-i18n";

import { threadKey } from "./entities.ts";

type Text = Msg | string;

export interface FamilyPlace {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly connected: boolean;
  /** Its version can move a family. */
  readonly able: boolean;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
}

export interface FamilyNode {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly parent: ScopedThreadRef | null;
  readonly depth: number;
  /** Empty when no server knows it, and so is `machine`. */
  readonly title: string;
  readonly machine: string;
  readonly isLead: boolean;
  /** What the thread itself says of its parent. The server compares it at the start. */
  readonly pointer: string;
  /** The thread it was before it came to its machine. */
  readonly movedFrom?: ScopedThreadRef | undefined;
  readonly status: "idle" | "working" | "asking";
  readonly workingSince: number | null;
  readonly place: "ready" | "unreachable" | "old";
  /**
   * On a machine this app does not see. False `linked`: its parent's machine cannot change anything
   * there. False `confirmed`: its own machine did not say that it is still under its parent.
   */
  readonly elsewhere?: { readonly linked: boolean | undefined; readonly confirmed: boolean };
  /** The topmost thread that is not confirmed, this one or one above it. */
  readonly unsure?: string | undefined;
  /** Of the root: threads known to be below it that name another parent, which nobody sees. */
  readonly lost?: ReadonlyArray<string>;
}

const refOf = ({ environmentId, threadId }: ScopedThreadRef): ScopedThreadRef => ({
  environmentId,
  threadId,
});
const WORKING: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const MAX_DEPTH = 32;

interface Copy extends ScopedThreadRef {
  readonly place: FamilyPlace;
  readonly shell: OrchestrationV2ThreadShell;
}

/** A thread on a machine this app does not see. */
interface Unseen extends ScopedThreadRef {
  readonly title: string;
  readonly machine: string;
  readonly isLead: boolean;
  readonly linked?: boolean;
  readonly confirmed?: boolean;
}

/** The lead's tag. What a thread was led by before says something only of a copy it left behind. */
const leadTagOf = (shell: OrchestrationV2ThreadShell): string | null =>
  ledByTagOf(shell) ?? (shell.handoff?.state === "departed" ? formerLedByTagOf(shell) : null);

/** Whether any thread names this one as what it is under. Quick, and `familyTree` has the last word. */
export function isNamedAsParent(
  places: ReadonlyArray<FamilyPlace>,
  { id, movedFrom }: Pick<OrchestrationV2ThreadShell, "id" | "movedFrom">,
): boolean {
  const known: ReadonlyArray<ThreadId> = movedFrom === undefined ? [id] : [id, movedFrom.threadId];
  const ids = new Set<ThreadId | undefined | null>(known);
  const tags = new Set<string | null>(known.map((one) => ledByTag(one)));
  return places.some(({ threads }) =>
    threads.some(
      (shell) =>
        ids.has(shell.lineage.parentThreadId) ||
        ids.has(shell.delegatedFrom?.threadId) ||
        tags.has(leadTagOf(shell)),
    ),
  );
}

/** Below `root` in the order of a list: each thread before those under it. */
export function familyTree(
  places: ReadonlyArray<FamilyPlace>,
  root: ScopedThreadRef,
  /** What the root keeps of threads it sent to machines this app is not connected to. */
  recorded: ReadonlyArray<OrchestrationV2Subagent> = [],
  /** What the servers know of other machines, by the thread that was asked about. */
  elsewhere: ReadonlyMap<string, Pick<FamilyMoveElsewhere, "threads" | "answered">> = new Map(),
): ReadonlyArray<FamilyNode> {
  const copies = new Map<string, Copy>();
  const byTag = new Map<string, Array<Copy>>();
  for (const place of places)
    for (const shell of place.threads) {
      const copy = { environmentId: place.environmentId, threadId: shell.id, place, shell };
      copies.set(threadKey(copy), copy);
      const tag = ledByTag(shell.id);
      const same = byTag.get(tag);
      if (same === undefined) byTag.set(tag, [copy]);
      else same.push(copy);
    }
  /** By places this app does not see, the thread that came from there. */
  const cameFrom = new Map<string, string>();
  for (const [key, copy] of copies) {
    const { movedFrom } = copy.shell;
    if (movedFrom === undefined || copies.has(threadKey(movedFrom))) continue;
    cameFrom.set(threadKey(movedFrom), key);
    const tag = ledByTag(movedFrom.threadId);
    byTag.set(tag, [...(byTag.get(tag) ?? []), copy]);
  }
  /** Where a thread is now. A relative can still name the place it left. */
  const latest = (ref: ScopedThreadRef): string => {
    let at = threadKey(ref);
    if (!copies.has(at)) at = cameFrom.get(at) ?? at;
    for (let step = 0; step < MAX_DEPTH; step++) {
      const handoff = copies.get(at)?.shell.handoff;
      if (handoff?.state !== "departed") return at;
      at = threadKey(handoff);
    }
    return at;
  };
  const parentOf = ({ environmentId, shell }: Copy): string | null => {
    const tag = leadTagOf(shell);
    const from = shell.delegatedFrom ?? null;
    if (tag !== null) {
      const named = byTag.get(tag) ?? [];
      const at = (from ?? { environmentId }).environmentId;
      const lead =
        named.find((copy) => copy.environmentId === at) ??
        (from === null && named.length === 1 ? named[0] : undefined);
      if (lead !== undefined) return latest(lead);
    }
    const { parentThreadId, relationshipToParent } = shell.lineage;
    if (relationshipToParent === "subagent" && parentThreadId !== null)
      return latest({ environmentId, threadId: parentThreadId });
    return from === null ? null : latest(refOf(from));
  };
  const children = new Map<string, Array<Copy>>();
  const addChild = (parent: string, copy: Copy) => {
    const beside = children.get(parent);
    if (beside === undefined) children.set(parent, [copy]);
    else beside.push(copy);
  };
  /** By the tag of a lead this app does not see, those that name it by that alone. */
  const tagged = new Map<string, Array<Copy>>();
  for (const copy of copies.values()) {
    const { shell } = copy;
    if (
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      shell.handoff?.state === "departed" ||
      shell.lineage.workflowStep === true ||
      isProviderNativeSubagentThread(shell)
    )
      continue;
    const parent = parentOf(copy);
    const tag = ledByTagOf(shell);
    if (parent !== null) addChild(parent, copy);
    else if (tag !== null && !byTag.has(tag)) tagged.set(tag, [...(tagged.get(tag) ?? []), copy]);
  }

  const first = copies.get(latest(root));
  if (first === undefined) return [];
  const connected = new Map(places.map((place) => [place.environmentId, place]));
  const unseen = new Map<string, Map<string, Unseen>>();
  const parentOfUnseen = new Map<string, string>();
  const recalled = new Set<Copy>();
  const recall = (key: string) => {
    const copy = copies.get(key);
    if (copy !== undefined) recalled.add(copy);
  };
  const addUnseen = (parent: string, { environmentId, threadId, ...said }: Unseen) => {
    const key = latest({ environmentId, threadId });
    recall(key);
    // Seen here, or on a connected machine that no longer has it.
    if (copies.has(key) || connected.get(environmentId)?.connected === true) return;
    const before = parentOfUnseen.get(key);
    const known = before === undefined ? undefined : unseen.get(before)?.get(key);
    if (before !== undefined) unseen.get(before)?.delete(key);
    parentOfUnseen.set(key, parent);
    const beside = unseen.get(parent) ?? new Map<string, Unseen>();
    unseen.set(parent, beside);
    beside.set(key, {
      environmentId,
      threadId,
      ...said,
      ...(said.linked === undefined && before === parent && known?.linked !== undefined
        ? { linked: known.linked }
        : {}),
      title: said.title || (known?.title ?? ""),
      machine: said.machine || (known?.machine ?? ""),
    });
  };
  /** A machine that was asked has the last word on its own threads. */
  const isDenied = (parent: string, ref: ScopedThreadRef) =>
    elsewhere.get(parent)?.answered.includes(ref.environmentId) === true;
  const top = threadKey(first);
  for (const { remoteChild, title } of recorded) {
    if (remoteChild === undefined) continue;
    // Its machine may deny it only because its link is outdated, which `isLost` tells apart.
    recall(latest(remoteChild));
    if (!isDenied(top, remoteChild))
      addUnseen(top, {
        ...refOf(remoteChild),
        title: title ?? remoteChild.title ?? "",
        machine: remoteChild.label,
        isLead: false,
      });
  }
  for (const copy of copies.values()) {
    const { handoff, title } = copy.shell;
    if (handoff?.state !== "departed") continue;
    const parent = parentOf(copy);
    if (parent !== null && !isDenied(parent, handoff))
      addUnseen(parent, {
        ...refOf(handoff),
        title,
        machine: handoff.label,
        isLead: isLeadThread(copy.shell),
      });
  }
  // What a thread's own machine said comes last, so it stands.
  for (const confirmed of [false, true])
    for (const [asked, { threads, answered }] of elsewhere)
      for (const { parent, linked, ...thread } of threads) {
        if (answered.includes(thread.environmentId) !== confirmed) continue;
        const above = latest(parent);
        // Only the parent's own machine tells its child of a move, so only its link counts.
        const isItsMachine = copies.get(above)?.environmentId === copies.get(asked)?.environmentId;
        addUnseen(above, {
          ...thread,
          confirmed,
          ...(isItsMachine && linked !== undefined ? { linked } : {}),
        });
      }
  const unseenByTag = new Map<string, Array<Unseen & { readonly key: string }>>();
  for (const beside of unseen.values())
    for (const [key, one] of beside) {
      const tag = ledByTag(one.threadId);
      unseenByTag.set(tag, [...(unseenByTag.get(tag) ?? []), { ...one, key }]);
    }
  // A tag names no machine. If it fits leads on several, only one on the thread's own counts.
  for (const [tag, those] of tagged) {
    const named = unseenByTag.get(tag) ?? [];
    for (const copy of those) {
      const lead =
        named.find(({ environmentId }) => environmentId === copy.environmentId) ??
        (named.length === 1 ? named[0] : undefined);
      if (lead !== undefined) addChild(lead.key, copy);
    }
  }

  const nodes: Array<FamilyNode> = [];
  const seen = new Set<string>();
  const addBelow = (key: string, ref: ScopedThreadRef, depth: number, unsure?: string) => {
    const below = [...(children.get(key) ?? [])].sort(
      (left, right) =>
        DateTime.toEpochMillis(left.shell.createdAt) -
        DateTime.toEpochMillis(right.shell.createdAt),
    );
    for (const child of below) add(child, ref, depth, unsure);
    for (const [childKey, child] of unseen.get(key) ?? []) {
      if (seen.has(childKey) || depth > MAX_DEPTH) continue;
      seen.add(childKey);
      const confirmed = child.confirmed === true;
      const isUnsure = unsure ?? (confirmed ? undefined : childKey);
      nodes.push({
        key: childKey,
        ref: refOf(child),
        parent: ref,
        depth,
        title: child.title,
        machine: connected.get(child.environmentId)?.machine ?? child.machine,
        isLead: child.isLead,
        pointer: "",
        status: "idle",
        workingSince: null,
        place: "unreachable",
        elsewhere: { linked: child.linked, confirmed },
        unsure: isUnsure,
      });
      addBelow(childKey, refOf(child), depth + 1, isUnsure);
    }
  };
  const add = (copy: Copy, parent: ScopedThreadRef | null, depth: number, unsure?: string) => {
    const key = threadKey(copy);
    if (seen.has(key) || depth > MAX_DEPTH) return;
    seen.add(key);
    const { shell, place } = copy;
    // Its status is that of the newest message, which may only wait behind the turn at work.
    const isWorking =
      shell.activityRunStatus === undefined
        ? WORKING.has(shell.status)
        : shell.activityRunStatus !== null;
    const workingSince = shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? null;
    nodes.push({
      key,
      ref: refOf(copy),
      parent,
      depth,
      title: shell.title,
      machine: place.machine,
      isLead: isLeadThread(shell),
      pointer: familyPointer(shell),
      movedFrom: shell.movedFrom,
      status: !isWorking ? "idle" : shell.pendingRuntimeRequest !== null ? "asking" : "working",
      workingSince:
        isWorking && workingSince !== null ? DateTime.toEpochMillis(workingSince) : null,
      place: !place.connected ? "unreachable" : place.able ? "ready" : "old",
      unsure,
    });
    addBelow(key, refOf(copy), depth + 1, unsure);
  };
  add(first, null, 0);
  /** It still names a place its parent left, or a lead on a machine this app does not see. */
  const isLost = (copy: Copy) => {
    const { archivedAt, deletedAt, handoff } = copy.shell;
    if (archivedAt !== null || deletedAt !== null || handoff?.state === "departed") return false;
    const parent = parentOf(copy);
    if (parent !== null) return !copies.has(parent) && !parentOfUnseen.has(parent);
    const tag = ledByTagOf(copy.shell);
    return tag !== null && !byTag.has(tag);
  };
  const lost = [...recalled].flatMap((copy) =>
    !seen.has(threadKey(copy)) && isLost(copy) ? [copy.shell.title] : [],
  );
  return lost.length === 0 ? nodes : nodes.map((node, at) => (at === 0 ? { ...node, lost } : node));
}

export type FamilyObstacle =
  | FamilyMoveObstacle["code"]
  | "there"
  | "unreachable"
  | "old"
  | "checking"
  | "project";

export interface FamilyRowState {
  readonly node: FamilyNode;
  /** Null when it can go. */
  readonly obstacle: FamilyObstacle | null;
  readonly detail: string | undefined;
  readonly projectId: ProjectId | undefined;
  readonly goes: boolean;
}

/** Threads of one project on one machine go to one project there. */
export const familyProjectKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  JSON.stringify([environmentId, projectId]);

export function familyRows(input: {
  readonly nodes: ReadonlyArray<FamilyNode>;
  readonly destination: EnvironmentId;
  readonly inspected: ReadonlyMap<string, FamilyMoveInspected>;
  /** Machines that could not be asked, with the reason. */
  readonly failed: ReadonlyMap<EnvironmentId, string>;
  readonly projects: ReadonlyMap<string, ProjectId>;
  readonly choice: FamilyMoveChoice;
  readonly picked: ReadonlySet<string>;
}): ReadonlyArray<FamilyRowState> {
  const { nodes, destination, inspected, failed, projects, choice, picked } = input;
  const root = nodes[0];
  return nodes.map((node) => {
    const { environmentId } = node.ref;
    const answer = inspected.get(node.key);
    const projectId =
      answer?.needsProject === true
        ? projects.get(familyProjectKey(environmentId, answer.projectId))
        : undefined;
    const obstacle: FamilyObstacle | null =
      environmentId === destination
        ? "there"
        : node.place !== "ready"
          ? node.place
          : failed.has(environmentId)
            ? "other"
            : answer === undefined
              ? "checking"
              : answer.obstacle !== null
                ? answer.obstacle.code
                : answer.needsProject === true && projectId === undefined
                  ? "project"
                  : null;
    // One that may have another lead by now goes only when the user picks it.
    const isWanted =
      choice === "own"
        ? picked.has(node.key)
        : node.unsure === undefined &&
          (choice === "everywhere" ||
            (choice === "machine" && environmentId === root?.ref.environmentId) ||
            (choice === "thread" && node === root));
    return {
      node,
      obstacle,
      detail: answer?.obstacle?.detail ?? failed.get(environmentId),
      projectId,
      goes: isWanted && obstacle === null,
    };
  });
}

/** The server's words for a machine that is off: long, and with its web address (PeerMcpClient). */
export const saysNoAnswer = (error: string): boolean =>
  /did not answer at \S|the call (did not run|may still have run) there\./i.test(error);

/** Why a thread stays although it was wanted, in plain words. Null while it is being checked. */
export const familyObstacleLabel = (
  { obstacle, detail, node }: Pick<FamilyRowState, "obstacle" | "detail" | "node">,
  destination: string,
): Text | null => {
  const { machine } = node;
  switch (obstacle) {
    case null:
      return null;
    case "checking":
      return msg("Checking whether it can move…");
    case "there":
      return msg`It is on ${{ destination }} already.`;
    case "unreachable":
      if (machine === "") return msg("Can’t move. This app is not connected to its machine.");
      return msg`Can’t move. This app is not connected to ${{ machine }}.`;
    case "old":
      return msg`Can’t move. Update T3 Code on ${{ machine }} first.`;
    case "not-linked":
      return msg`Can’t move. ${{ machine }} is not linked with ${{ destination }}.`;
    case "link-expired":
      return msg`Can’t move. The link from ${{ machine }} to ${{ destination }} expired.`;
    case "read-only":
      return msg`Can’t move. The link from ${{ machine }} to ${{ destination }} is read-only.`;
    case "offline":
      return msg`Can’t move now. ${{ destination }} does not answer ${{ machine }}.`;
    case "folder":
      return msg("Can’t move. Its folder is not a Git repository.");
    case "limited":
      return msg("Can’t move. It came over a limited link. Make it a normal thread first.");
    case "archived":
      return msg("Can’t move. It is archived.");
    case "moved":
      return msg`It has moved to ${{ place: detail ?? destination }}.`;
    case "moving":
      return msg("It is moving already.");
    case "missing":
      return msg("It is no longer there.");
    case "project":
      return msg`Choose its project on ${{ destination }} first.`;
    case "other":
      if (detail !== undefined && saysNoAnswer(detail))
        return familyObstacleLabel({ obstacle: "offline", detail, node }, destination);
      return msg`Can’t move. ${{ reason: detail ?? "" }}`;
  }
};
