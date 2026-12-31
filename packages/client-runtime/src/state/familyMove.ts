/**
 * Fork: moving a thread together with the threads under it. Everything the dialog says and does is
 * here, so that web, desktop and both phone apps only draw it. Nothing runs until one is open.
 */
import {
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  FAMILY_MOVE_WS_METHODS,
  type FamilyMoveChoice,
  type FamilyMoveElsewhere,
  type FamilyMoveInspected,
  type FamilyMoveJob,
  type FamilyMovePlan,
  type FamilyMovePlanThread,
  type FamilyMoveThreadState,
} from "@t3tools/contracts/familyMoveRpc";
import {
  linkOriginIsFenced,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadHandoff,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadHandoffOption } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadMoveLeaves } from "@t3tools/contracts/threadMoveFork";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg, type Msg, part, plural } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { threadKey } from "./entities.ts";
import {
  type FamilyNode,
  familyObstacleLabel,
  saysNoAnswer,
  type FamilyPlace,
  familyProjectKey,
  familyRows,
  type FamilyRowState,
  familyTree,
  isNamedAsParent,
} from "./familyMoveTree.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { defaultHandoffTarget, threadAwaitsAdoption, threadCanStartHandoff } from "./peerLinks.ts";
import type { ThreadListStatus } from "./threadStatus.ts";
import type { SidebarRowLayout, SidebarRowToken } from "../threadRowLayout.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "./runtime.ts";

export type FamilyText = Msg | string | ((m: M) => string);
/** Says one of these texts in the user's language. */
export const familyText = (text: FamilyText, m: M): string =>
  typeof text === "function" ? text(m) : m(text as Msg);

/** Says why a move failed, where the server's own words are for a log rather than a person. */
export const moveFailure = (error: string, place: string): FamilyText =>
  saysNoAnswer(error) ? msg`${{ label: place }} did not answer` : moveFailureThere(error);
const moveFailureThere = (error: string): FamilyText =>
  // HandoffNotARepositoryError, which names the folder's whole path.
  error.endsWith(" is not a git checkout with a commit.")
    ? msg("Its folder is not a Git repository, or has no commit yet.")
    : error;

/** Whether what the user sends now waits for the family's move instead of joining the turn. */
export const waitsForFamilyMove = (
  thread: { readonly handoff?: OrchestrationV2ThreadHandoff | null | undefined } | null | undefined,
): boolean => thread?.handoff?.state === "pending" && thread.handoff.family !== undefined;

export interface FamilyMoveRow {
  readonly key: string;
  /** Where it is, or was when the move began. */
  readonly environmentId: EnvironmentId;
  readonly depth: number;
  readonly title: FamilyText;
  readonly isLead: boolean;
  readonly machine: string;
  /** Where it goes. Null when it stays. */
  readonly to: string | null;
  /** Said in place of where it goes, once the move runs. */
  readonly status: FamilyText | null;
  readonly tone: "plain" | "muted" | "done" | "active" | "warning" | "error";
  readonly lines: ReadonlyArray<FamilyText>;
  readonly isNew: boolean;
  /** For the user's own selection. */
  readonly check: { readonly checked: boolean; readonly disabled: boolean } | null;
  readonly canRetry: boolean;
  /** The whole row for a screen reader. */
  readonly label: FamilyText;
}

export interface FamilyMoveProject {
  readonly key: string;
  /** A thread that needs it. The app's own picker offers the projects there for it. */
  readonly threadRef: ScopedThreadRef;
  readonly machine: string;
  readonly projectId: ProjectId | undefined;
}

export type FamilyMoveView =
  | { readonly kind: "loading" }
  | {
      readonly kind: "choose";
      readonly destinations: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly label: string;
      }>;
      readonly destination: {
        readonly environmentId: EnvironmentId;
        readonly label: string;
      } | null;
      readonly choices: ReadonlyArray<{
        readonly id: FamilyMoveChoice;
        readonly label: FamilyText;
        /** Null while no machine is chosen. */
        readonly count: FamilyText | null;
        readonly selected: boolean;
      }>;
      readonly rows: ReadonlyArray<FamilyMoveRow>;
      readonly projects: ReadonlyArray<FamilyMoveProject>;
      /** The tree is not the one it was when the dialog opened. */
      readonly changed: FamilyText | null;
      readonly notes: ReadonlyArray<FamilyText>;
      readonly error: FamilyText | null;
      readonly action: { readonly label: FamilyText; readonly enabled: boolean };
      readonly starting: boolean;
    }
  | {
      readonly kind: "progress";
      readonly title: FamilyText;
      readonly alert: { readonly title: FamilyText; readonly text: FamilyText } | null;
      readonly moved: number;
      readonly total: number;
      readonly count: FamilyText;
      readonly sentence: FamilyText | null;
      readonly rows: ReadonlyArray<FamilyMoveRow>;
      readonly footnote: FamilyText | null;
      readonly error: FamilyText | null;
      /** Machines that never got their part, which one press starts. */
      readonly start: FamilyText | null;
      readonly stop: FamilyText | null;
      /** Ends the turns the move waits for. Null where a server cannot, or none is at work. */
      readonly cut: FamilyText | null;
      /** Asked before that, in place of the list. */
      readonly confirm: {
        readonly title: FamilyText;
        readonly text: FamilyText;
        readonly keep: FamilyText;
        readonly cut: FamilyText;
      } | null;
      /** Nothing goes on by itself, with something left: back to the choices. */
      readonly again: FamilyText | null;
    };

const CHOICES = ["thread", "machine", "everywhere", "own"] as const;
/** So many threads are asked about at once, and the rows fill as the answers come. */
const INSPECTED_AT_ONCE = 100;
const MINUTE = 60_000;

const countLabel = (count: number): FamilyText =>
  msg`${plural(count, {
    one: part`${{ count }} thread`,
    other: part`${{ count }} threads`,
  })}`;
const ofLabel = (count: number, total: number): FamilyText =>
  count === total ? countLabel(count) : msg`${{ count }} of ${{ total }} threads`;

const leavesLines = (leaves: ThreadMoveLeaves | undefined, machine: string): Array<FamilyText> =>
  leaves === undefined
    ? []
    : [
        ...(leaves.olderMessages === 0
          ? []
          : [
              msg`Left on ${{ machine }}: ${plural(leaves.olderMessages, {
                one: part`${{ count: leaves.olderMessages }} older message`,
                other: part`${{ count: leaves.olderMessages }} older messages`,
              })}.`,
            ]),
        ...(leaves.ignoredFiles ? [msg`Left on ${{ machine }}: files that Git ignores.`] : []),
        ...(leaves.attachments
          ? [msg`Left on ${{ machine }}: pictures and files in messages.`]
          : []),
      ];

const titleText = (title: string): FamilyText => title || msg("Thread without a known title");
/** Said where no server knows the name of its machine. */
const staysSomewhere = (machine: string): FamilyText | null =>
  machine === "" ? msg("Stays on another machine") : null;

/** Why it is not certain that a thread belongs to this family. */
const unsureLine =
  (node: FamilyNode, unconfirmed: FamilyNode): FamilyText =>
  (m) => {
    const { machine } = unconfirmed;
    if (node === unconfirmed)
      return machine === ""
        ? m(msg("Its machine has not confirmed that it still belongs here."))
        : m(msg`${{ machine }} has not confirmed that it still belongs here.`);
    const title = familyText(titleText(unconfirmed.title), m);
    return machine === ""
      ? m(msg`The machine of ${{ title }} has not confirmed that it still belongs here.`)
      : m(msg`${{ machine }} has not confirmed that ${{ title }} still belongs here.`);
  };

const labelOf =
  (
    { title, machine, to, status, lines }: Omit<FamilyMoveRow, "label">,
    stays: FamilyText,
  ): FamilyText =>
  (m) =>
    [
      familyText(title, m),
      status !== null
        ? familyText(status, m)
        : to === null
          ? familyText(stays, m)
          : m(msg`${{ machine }} to ${{ place: to }}`),
      ...lines.map((line) => familyText(line, m)),
    ].join(". ");
const withLabel = (row: Omit<FamilyMoveRow, "label">): FamilyMoveRow => ({
  ...row,
  label: labelOf(row, msg`Stays on ${{ machine: row.machine }}`),
});

const OVER: ReadonlySet<FamilyMoveThreadState["state"]> = new Set([
  "moved",
  "failed",
  "stopped",
  "gone",
]);

interface Part {
  readonly job: FamilyMoveJob;
  readonly states: ReadonlyMap<ThreadId, FamilyMoveThreadState>;
}

/** The parts of one move, by machine. */
type Parts = ReadonlyMap<EnvironmentId, Part>;
type Jobs = ReadonlyMap<EnvironmentId, ReadonlyArray<FamilyMoveJob>>;

/** Moves that a machine still works on. */
const runningIn = (jobs: Jobs): ReadonlySet<string> =>
  new Set(
    [...jobs.values()]
      .flat()
      .filter(({ threads }) => threads.some(({ state }) => !OVER.has(state)))
      .map(({ plan }) => plan.id),
  );

/** The move this thread is part of, wherever its parts run: one that still runs, else the newest. */
export function familyMoveOf(
  jobs: Jobs,
  thread: ScopedThreadRef,
  /** Also this move, which may name the thread by the place an earlier one took it to. */
  id: string | null = null,
  /** Not these, whatever the clocks of their machines say. */
  left: ReadonlySet<string> = new Set(),
): { readonly plan: FamilyMovePlan; readonly startedAt: string; readonly parts: Parts } | null {
  const key = threadKey(thread);
  const running = runningIn(jobs);
  const isAhead = (job: FamilyMoveJob, of: FamilyMoveJob) =>
    running.has(job.plan.id) === running.has(of.plan.id)
      ? job.startedAt > of.startedAt
      : running.has(job.plan.id);
  let first: FamilyMoveJob | undefined;
  for (const all of jobs.values())
    for (const job of all) {
      if (left.has(job.plan.id)) continue;
      const isIn =
        job.plan.id === id ||
        job.plan.threads.some((one) => one.moves && threadKey(one) === key) ||
        job.threads.some(({ to }) => to !== undefined && threadKey(to) === key) ||
        threadKey(job.plan.root) === key;
      if (isIn && (first === undefined || isAhead(job, first))) first = job;
    }
  return first === undefined ? null : moveOf(jobs, first);
}

const moveOf = (jobs: Jobs, { plan, startedAt }: FamilyMoveJob) => {
  const parts = new Map<EnvironmentId, Part>();
  for (const [environmentId, all] of jobs) {
    const job = all.find((one) => one.plan.id === plan.id);
    if (job !== undefined)
      parts.set(environmentId, {
        job,
        states: new Map(job.threads.map((state) => [state.threadId, state])),
      });
  }
  return { plan, startedAt, parts };
};

type Move = NonNullable<ReturnType<typeof familyMoveOf>>;

const stateIn = ({ parts }: Move, { environmentId, threadId }: ScopedThreadRef) =>
  parts.get(environmentId)?.states.get(threadId);

type Phase = "moving" | "moved" | "partly" | "stopped" | "not";

const titleWithRoot = (phase: Phase, title: string, place: string): FamilyText => {
  switch (phase) {
    case "moving":
      return msg`Moving ${{ title }} to ${{ place }}`;
    case "moved":
      return msg`Moved to ${{ place }}`;
    case "partly":
      return msg`Partly moved to ${{ place }}`;
    case "stopped":
      return msg`Stopped moving to ${{ place }}`;
    case "not":
      return msg`Not moved to ${{ place }}`;
  }
};

/** When the thread the dialog was opened on stays, only the threads that move are counted. */
const titleOf = (phase: Phase, moved: number, count: number, place: string): FamilyText => {
  switch (phase) {
    case "moving":
      return msg`${plural(count, {
        one: part`Moving ${{ count }} thread to ${{ place }}`,
        other: part`Moving ${{ count }} threads to ${{ place }}`,
      })}`;
    case "moved":
      return msg`${plural(count, {
        one: part`Moved ${{ count }} thread to ${{ place }}`,
        other: part`Moved ${{ count }} threads to ${{ place }}`,
      })}`;
    case "partly":
      return msg`Moved ${{ moved }} of ${{ count }} threads to ${{ place }}`;
    case "stopped":
      return msg`${plural(count, {
        one: part`Stopped moving ${{ count }} thread to ${{ place }}`,
        other: part`Stopped moving ${{ count }} threads to ${{ place }}`,
      })}`;
    case "not":
      return msg`${plural(count, {
        one: part`${{ count }} thread not moved to ${{ place }}`,
        other: part`${{ count }} threads not moved to ${{ place }}`,
      })}`;
  }
};

/** What the dialog shows once a move began. */
export function familyProgress(input: {
  readonly move: Move;
  /** The family as it is now, for what is new and how long one has worked. */
  readonly nodes: ReadonlyArray<FamilyNode>;
  readonly isConnected: (environmentId: EnvironmentId) => boolean;
  readonly now: number;
  readonly error: FamilyText | null;
  /** The user is asked whether to end the turns that still run. */
  readonly isAsking?: boolean;
}): Extract<FamilyMoveView, { kind: "progress" }> {
  const { move, nodes, isConnected, now, error, isAsking = false } = input;
  const { plan, parts } = move;
  const to = plan.destination.label;
  const live = new Map(nodes.map((node) => [node.key, node]));
  const moving = plan.threads.filter(({ moves }) => moves);
  /** No machine knows of its move, and it is not where it was. Its part may be forgotten by now. */
  const hasLeft = (thread: FamilyMovePlanThread) =>
    stateIn(move, thread) === undefined &&
    isConnected(thread.environmentId) &&
    nodes.length > 0 &&
    !live.has(threadKey(thread));
  const isOver = (thread: FamilyMovePlanThread) => {
    const state = stateIn(move, thread)?.state;
    return state === undefined ? hasLeft(thread) : OVER.has(state);
  };
  const left = moving.filter((thread) => !isOver(thread));
  const byKey = new Map(plan.threads.map((thread) => [threadKey(thread), thread]));
  const isUnder = (thread: FamilyMovePlanThread, above: FamilyMovePlanThread) => {
    const seen = new Set<string>();
    for (let up = thread.parent; up !== null; up = byKey.get(threadKey(up))?.parent ?? null) {
      const key = threadKey(up);
      if (key === threadKey(above)) return true;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return false;
  };
  const depthOf = (thread: FamilyMovePlanThread) => {
    let depth = 0;
    for (let up = thread.parent; up !== null && depth < 32; depth++)
      up = byKey.get(threadKey(up))?.parent ?? null;
    return depth;
  };
  const paused = [...parts.values()].some(({ job }) => job.paused);
  /** Whether its machine first lets every thread that moves finish, and starts no new turn. */
  const pauses = ({ environmentId }: FamilyMovePlanThread) =>
    parts.get(environmentId)?.job.pauses === true;
  const finishing = moving.filter((thread) => stateIn(move, thread)?.state === "finishing");
  const notStarted = new Set(
    moving
      .filter(
        (thread) =>
          !parts.has(thread.environmentId) && isConnected(thread.environmentId) && !hasLeft(thread),
      )
      .map(({ machine }) => machine),
  );

  const subagentsWork = msg("Waiting for its subagents to finish");
  const rows = plan.threads.map((thread): FamilyMoveRow => {
    const { machine } = thread;
    const state = stateIn(move, thread);
    const node = live.get(threadKey(thread));
    const base = {
      key: threadKey(thread),
      environmentId: thread.environmentId,
      depth: depthOf(thread),
      title: titleText(thread.title),
      isLead: thread.isLead,
      machine,
      to: null,
      lines: [],
      isNew: false,
      check: null,
      canRetry:
        isConnected(thread.environmentId) &&
        (state?.state === "failed" || (state?.state === "stopped" && left.length > 0)),
    };
    const say = (
      status: FamilyText | null,
      tone: FamilyMoveRow["tone"],
      lines: ReadonlyArray<FamilyText> = [],
    ) => withLabel({ ...base, status, tone, lines });
    if (!thread.moves) return say(staysSomewhere(machine), "muted");
    switch (state?.state) {
      case undefined:
        if (hasLeft(thread)) return say(msg`No longer on ${{ machine }}`, "muted");
        return isConnected(thread.environmentId)
          ? say(msg`Not started on ${{ machine }}`, "warning")
          : say(msg`${{ machine }} is not connected`, "warning");
      case "moved":
        return say(msg`Moved to ${{ place: to }}`, "done");
      case "failed":
        return say(msg("Could not move"), "error", [moveFailure(state.error ?? "", to)]);
      case "gone":
        return say(msg`No longer on ${{ machine }}`, "muted");
      case "stopped":
        return say(null, "muted");
      case "moving":
        return paused && state.mayBeThere === true
          ? say(msg`Paused until ${{ place: to }} answers`, "warning")
          : say(msg`Moving to ${{ place: to }}…`, "active");
      case "finishing": {
        if (state.waitsFor === "subagents") return say(subagentsWork, "active");
        if (node?.status === "asking")
          return say(
            msg("Waits for your answer"),
            "active",
            pauses(thread) ? [msg("The move waits until you answer in this thread.")] : [],
          );
        const since = node?.workingSince ?? null;
        return since === null
          ? say(msg("Finishing its turn"), "active")
          : say((m) => m(msg`Working for ${{ time: formatDuration(now - since, m) }}`), "active");
      }
      case "waiting": {
        if (paused) return say(msg`Keeps working on ${{ machine }}`, "muted");
        if (pauses(thread))
          return finishing.some(({ environmentId }) => environmentId === thread.environmentId)
            ? say(msg("Paused until the others are done"), "muted")
            : say(msg("Moves soon"), "muted");
        const before = left.filter((other) => other !== thread && isUnder(other, thread));
        if (before.length === 0)
          return state.waitsFor === "subagents"
            ? say(subagentsWork, "active")
            : say(msg("Moves soon"), "muted");
        return say(msg`Moves after ${{ title: before[0]!.title }}`, "muted");
      }
    }
  });

  // Threads that came under the family since. What was shown at the start is what happens.
  const known = new Set(plan.threads.map(threadKey));
  for (const { job } of parts.values())
    for (const state of job.threads) if (state.to !== undefined) known.add(threadKey(state.to));
  // One on a machine this app does not see may only be an old record, so it is not called new.
  const unsure = new Set<string>();
  for (const node of nodes) {
    if (known.has(node.key)) continue;
    // One that arrived is listed there a moment before the machine it left says where it went.
    if (node.movedFrom !== undefined && known.has(threadKey(node.movedFrom))) continue;
    const isUnder = node.parent !== null && unsure.has(threadKey(node.parent));
    if (node.elsewhere !== undefined || isUnder) {
      unsure.add(node.key);
      continue;
    }
    const { key, depth, title, isLead, machine } = node;
    rows.push(
      withLabel({
        key,
        environmentId: node.ref.environmentId,
        depth,
        title: titleText(title),
        isLead,
        machine,
        to: null,
        status: staysSomewhere(machine),
        tone: "muted",
        lines: [msg("New since the start, so it is not part of this move.")],
        isNew: true,
        check: null,
        canRetry: false,
      }),
    );
  }

  const count = (state: FamilyMoveThreadState["state"]) =>
    moving.filter((thread) => stateIn(move, thread)?.state === state).length;
  const moved = count("moved");
  const total = moving.length;
  const allPause = finishing.every(pauses);
  const toCut = finishing.filter((thread) => pauses(thread) && isConnected(thread.environmentId));
  const mayBeThere = paused
    ? moving.find((thread) => stateIn(move, thread)?.mayBeThere === true)
    : undefined;
  const stays = moving.filter((thread) => {
    const state = stateIn(move, thread)?.state;
    return state === "waiting" || state === "finishing";
  });
  /** Those a press on "Stop" reaches. */
  const stoppable = stays.filter(({ environmentId }) => isConnected(environmentId));
  const from = new Set(stoppable.map(({ machine }) => machine));
  const [onlyFrom] = from;
  const isDone = left.length === 0;
  // A part nobody has, or that no machine will take any more, must not keep the user here.
  const isAtRest = left.every((thread) => stateIn(move, thread) === undefined);
  const failed = count("failed");
  const again = isAtRest && moved < total;
  const unreachable = new Set(
    left.filter(({ environmentId }) => !isConnected(environmentId)).map(({ machine }) => machine),
  );
  const footnotes: ReadonlyArray<FamilyText> = [
    ...(mayBeThere !== undefined
      ? [
          msg`${{ title: mayBeThere.title }} was just moving and may already be on ${{ place: to }}. It waits, so that it never runs twice.`,
        ]
      : stoppable.length > 0
        ? [
            stoppable.length === 1
              ? msg("If you stop, the thread that has not moved stays where it is.")
              : msg`If you stop, the ${{ count: stoppable.length }} threads that have not moved stay where they are.`,
            ...(moved === 0
              ? []
              : [msg`What has moved stays on ${{ place: to }} and still reports to its lead.`]),
            ...(stoppable.some(pauses)
              ? [msg("Messages that waited start then, except those on hold.")]
              : []),
          ]
        : isDone && failed > 0
          ? [msg("What could not move works on where it is, and still reports to its lead.")]
          : []),
    ...(unreachable.size === 0
      ? []
      : [
          msg`This app is not connected to ${{ machines: [...unreachable].join(", ") }}. Threads there may still move to ${{ place: to }}.`,
        ]),
  ];
  const root = byKey.get(threadKey(plan.root));
  const phase = !again
    ? isDone
      ? "moved"
      : "moving"
    : count("stopped") > 0
      ? "stopped"
      : moved > 0
        ? "partly"
        : "not";
  return {
    kind: "progress",
    title:
      root?.moves === true
        ? titleWithRoot(phase, root.title, to)
        : titleOf(phase, moved, total, to),
    alert: paused
      ? {
          title: msg`${{ place: to }} is not answering`,
          text: msg`The move goes on by itself when ${{ place: to }} is back.`,
        }
      : null,
    moved,
    total,
    count:
      again || paused
        ? msg`${{ moved }} of ${{ total }} moved`
        : isDone
          ? msg`Done: ${{ moved }} of ${{ total }} moved`
          : finishing.length > 0 && allPause
            ? msg`Finishing up: ${{ count: finishing.length }} of ${{ total }} still at work`
            : msg`Moving: ${{ moved }} of ${{ total }} moved`,
    sentence:
      finishing.length === 0
        ? null
        : allPause
          ? finishing.length === 1
            ? msg`Waiting for ${{ title: finishing[0]!.title }} to finish its turn. Meanwhile the threads that move start no new one. New messages wait and move along.`
            : msg`Waiting for ${{ count: finishing.length }} threads to finish their turns. Meanwhile the threads that move start no new one. New messages wait and move along.`
          : finishing.length === 1
            ? msg`Waiting for ${{ title: finishing[0]!.title }} to finish its turn. New messages to it wait and move with it.`
            : msg`Waiting for ${{ count: finishing.length }} threads to finish their turns. New messages to them wait and move with them.`,
    rows,
    footnote:
      footnotes.length === 0 ? null : (m) => footnotes.map((note) => familyText(note, m)).join(" "),
    error,
    start: notStarted.size === 0 ? null : msg`Start on ${{ machines: [...notStarted].join(", ") }}`,
    stop:
      stoppable.length === 0
        ? null
        : from.size === 1
          ? msg`Stop, keep ${{ count: stoppable.length }} on ${{ machine: onlyFrom! }}`
          : msg`Stop, keep ${{ count: stoppable.length }} where they are`,
    cut: toCut.length === 0 ? null : msg("Stop turns and move now"),
    confirm:
      !isAsking || toCut.length === 0
        ? null
        : {
            title: msg`${plural(toCut.length, {
              one: part`Stop ${{ count: toCut.length }} running turn?`,
              other: part`Stop ${{ count: toCut.length }} running turns?`,
            })}`,
            text: (m) =>
              m(
                msg`${{ titles: toCut.map(({ title }) => familyText(titleText(title), m)).join(", ") }}: what the agent is in the middle of is lost, with its running commands and subagents. The conversation and the code so far move along. After the move the agent is told and carries on by itself.`,
              ),
            keep: msg("Keep waiting"),
            cut: msg("Stop and move"),
          },
    again: again ? msg("Choose again") : null,
  };
}

/** Which page the dialog shows. Another one starts at its top, and so does a move once it ends. */
export const familyMovePage = (
  before: { readonly page: number; readonly kind: string; readonly isOver: boolean } | null,
  view: FamilyMoveView,
) => {
  const isOver = view.kind === "progress" && (view.again !== null || view.moved === view.total);
  if (before !== null && before.kind === view.kind && before.isOver === isOver) return before;
  const isNext = before !== null && (before.kind !== view.kind || isOver);
  return { page: (before?.page ?? 0) + (isNext ? 1 : 0), kind: view.kind, isOver };
};

/** Whether something of this move is still to happen. */
const isUnfinished = (move: Move) =>
  move.plan.threads.some((thread) => {
    if (!thread.moves) return false;
    const state = stateIn(move, thread)?.state;
    return state === undefined || !OVER.has(state);
  });
const hasFailed = (move: Move) =>
  [...move.parts.values()].some(({ job }) => job.threads.some(({ state }) => state === "failed"));

interface Picked {
  readonly keys: ReadonlySet<string>;
  /** Those of them that the user picked, rather than the dialog. */
  readonly byUser: ReadonlySet<string>;
}

interface Suggested {
  readonly destination?: EnvironmentId | undefined;
  readonly choice?: FamilyMoveChoice | undefined;
  /** The agent's request this answers. */
  readonly turnItemId?: TurnItemId | undefined;
}

type Command<Input> = (
  registry: AtomRegistry.AtomRegistry,
  target: { readonly environmentId: EnvironmentId; readonly input: Input },
) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;

type Asked<Input, Answer> = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Atom.Atom<AsyncResult.AsyncResult<Answer, unknown>>;

/** What a family move asks of the machines. */
interface FamilyMoveServer {
  readonly inspectAtom: Asked<
    {
      readonly destination: EnvironmentId;
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly leaves: boolean;
    },
    ReadonlyArray<FamilyMoveInspected>
  >;
  readonly jobsAtom: Asked<Record<string, never>, ReadonlyArray<FamilyMoveJob>>;
  readonly start: Command<{ readonly plan: FamilyMovePlan; readonly check: boolean }>;
  readonly stop: Command<{ readonly id: string }>;
  readonly stopTurns: Command<{ readonly id: string }>;
  readonly retry: Command<{ readonly id: string; readonly threadId: ThreadId }>;
}

export function createFamilyMoveServer<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
): FamilyMoveServer {
  const quiet = { reportFailure: false } as const;
  const start = createEnvironmentRpcCommand(runtime, {
    label: "family-move:start",
    tag: FAMILY_MOVE_WS_METHODS.start,
  });
  const stop = createEnvironmentRpcCommand(runtime, {
    label: "family-move:stop",
    tag: FAMILY_MOVE_WS_METHODS.stop,
  });
  const stopTurns = createEnvironmentRpcCommand(runtime, {
    label: "family-move:stop-turns",
    tag: FAMILY_MOVE_WS_METHODS.stopTurns,
  });
  const retry = createEnvironmentRpcCommand(runtime, {
    label: "family-move:retry",
    tag: FAMILY_MOVE_WS_METHODS.retry,
  });
  return {
    inspectAtom: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "family-move:inspect",
      tag: FAMILY_MOVE_WS_METHODS.inspect,
      staleTimeMs: 15_000,
    }),
    jobsAtom: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "family-move:jobs",
      tag: FAMILY_MOVE_WS_METHODS.subscribe,
    }),
    start: (registry, target) => runAtomCommand(registry, start, target, quiet),
    stop: (registry, target) => runAtomCommand(registry, stop, target, quiet),
    stopTurns: (registry, target) => runAtomCommand(registry, stopTurns, target, quiet),
    retry: (registry, target) => runAtomCommand(registry, retry, target, quiet),
  };
}

/** Where the threads of all machines are read. */
interface FamilyThreads {
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment">>
  >;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly subagentsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<{ readonly subagents: ReadonlyArray<OrchestrationV2Subagent> } | null>;
}
const createPlaces = (input: Omit<FamilyThreads, "subagentsAtom">) =>
  Atom.make((get): ReadonlyArray<FamilyPlace> =>
    [...get(input.serverConfigsAtom)].map(([environmentId, { environment }]) => ({
      environmentId,
      machine: environment.label,
      connected: get(input.connectionPhaseAtom(environmentId)) === "connected",
      able: environment.capabilities.familyMove === true,
      threads: get(input.snapshotAtom(environmentId))?.threads ?? [],
    })),
  );

/** Whether the family dialog has more to offer than the one for a single thread. */
const isFamily = (tree: ReadonlyArray<FamilyNode>) => tree.length > 1 || tree[0]?.isLead === true;

/**
 * Whether a thread can be sent to another machine while it works. A family's move waits for the turn
 * by itself, but the server refuses that of a single thread. False is safe: it can go once idle.
 */
export function createMovesWhileWorking(input: FamilyThreads) {
  const placesAtom = createPlaces(input);
  const familyOf = (isOpen: boolean) =>
    Atom.family((key: string) => {
      const ref = JSON.parse(key) as ScopedThreadRef;
      return Atom.make((get): boolean => {
        const places = get(placesAtom);
        const place = places.find(({ environmentId }) => environmentId === ref.environmentId);
        const shell = place?.threads.find(({ id }) => id === ref.threadId);
        if (place?.able !== true || shell === undefined) return false;
        if (isLeadThread(shell) || familyIsMoving(shell.handoff)) return true;
        const recorded = isOpen ? (get(input.subagentsAtom(ref))?.subagents ?? []) : [];
        // The whole tree is only built where there can be one, as a list asks for many threads.
        return (
          (recorded.length > 0 || isNamedAsParent(places, shell)) &&
          isFamily(familyTree(places, ref, recorded))
        );
      });
    });
  return {
    /** For a row of a list. It reads no thread's details, so it knows only of threads listed here. */
    listedAtom: familyOf(false),
    /** For the open thread, whose own record also names threads on machines not connected here. */
    openAtom: familyOf(true),
  };
}

/** Whether a family's move has yet to take the thread. Its menu entry then opens the progress. */
export const familyIsMoving = (handoff: EnvironmentThreadShell["handoff"] | undefined): boolean =>
  (handoff?.state === "pending" || handoff?.state === "departing") && handoff.family !== undefined;

/** What a row says of the copy a move left behind, if nothing in it still asks or runs. */
/** Where a row names its machine. A copy left behind says there where it went. */
export const isMachineName = ({ id, form }: Pick<SidebarRowToken, "id" | "form">): boolean =>
  id === "environment" && form !== "compact";
/** Else the row says it in place of its status, as one without a second line does. */
export const namesMachine = ({ top, middle, bottom }: SidebarRowLayout): boolean =>
  [...top, ...middle, ...bottom].some(isMachineName);

export const movedStatusLabel = (
  { handoff }: { readonly handoff?: EnvironmentThreadShell["handoff"] | undefined },
  status: ThreadListStatus,
): Msg | string | null =>
  handoff?.state === "departed" &&
  (status === "ready" || status === "failed" || status === "limited")
    ? msg({
        context: "thread status, the thread goes on on another machine, keep it short",
      })`Moved to ${{ machine: handoff.label }}`
    : null;

/** What the server refuses for a family's move too. Everything else waits. */
export const familyCanStartMove = (
  thread: Pick<EnvironmentThreadShell, "handoff" | "source" | "archivedAt">,
): boolean =>
  thread.archivedAt === null &&
  threadCanStartHandoff(thread.handoff) &&
  (thread.source.linkOrigin === undefined || !linkOriginIsFenced(thread.source.linkOrigin));

export function createFamilyMoves(
  server: FamilyMoveServer,
  input: FamilyThreads & {
    /** Where today's dialog could move this one thread. */
    readonly optionsAtom: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: ThreadId };
    }) => Atom.Atom<
      AsyncResult.AsyncResult<{ readonly options: ReadonlyArray<ThreadHandoffOption> }, unknown>
    >;
    /** The machines a machine is linked with. */
    readonly linkNamesAtom: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, never>;
    }) => Atom.Atom<
      AsyncResult.AsyncResult<
        { readonly links: ReadonlyArray<{ readonly environmentId: EnvironmentId }> },
        unknown
      >
    >;
    /** Threads with a message that waits on this device, which a moved thread would refuse. */
    readonly outboxKeysAtom: Atom.Atom<ReadonlySet<string>>;
    /** Makes a thread that arrived over a limited link the user's own. */
    readonly adopt: Command<{ readonly threadId: ThreadId }>;
    readonly newId: () => string;
  },
) {
  const { inspectAtom, jobsAtom } = server;

  const placesAtom = createPlaces(input);
  /** Machines that hear what is asked of them now. */
  const connectedAtom = Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        get(placesAtom)
          .filter(({ connected, able }) => connected && able)
          .map(({ environmentId }) => environmentId),
      ),
  );
  /** Machines whose threads pause before the first one leaves. */
  const pausingAtom = Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        [...get(input.serverConfigsAtom)].flatMap(([environmentId, { environment }]) =>
          environment.capabilities.familyMovePause === true ? [environmentId] : [],
        ),
      ),
  );
  const treeAtom = Atom.family((key: string) => {
    const root = JSON.parse(key) as ScopedThreadRef;
    return Atom.make((get) =>
      familyTree(get(placesAtom), root, get(input.subagentsAtom(root))?.subagents),
    );
  });
  const treeOf = ({ environmentId, threadId }: ScopedThreadRef) =>
    treeAtom(JSON.stringify({ environmentId, threadId }));

  const allJobsAtom = Atom.make((get): Jobs => {
    const all = new Map<EnvironmentId, ReadonlyArray<FamilyMoveJob>>();
    for (const { environmentId, connected, able } of get(placesAtom)) {
      if (!connected || !able) continue;
      const jobs = AsyncResult.getOrElse(get(jobsAtom({ environmentId, input: {} })), () => null);
      if (jobs !== null) all.set(environmentId, jobs);
    }
    return all;
  });
  const nowAtom = Atom.make((get) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- an atom's own refresh, outside an Effect
    const timer = setInterval(() => get.refreshSelf(), MINUTE);
    get.addFinalizer(() => clearInterval(timer));
    // oxlint-disable-next-line effecttsgo/global-date -- shown on the viewer's own clock
    return Date.now();
  });

  const failureText = (result: AsyncResult.AsyncResult<unknown, unknown>): FamilyText | null => {
    if (result._tag !== "Failure" || Cause.hasInterruptsOnly(result.cause)) return null;
    const error = Cause.squash(result.cause) as { readonly reason?: unknown; message?: unknown };
    return error?.reason === "changed"
      ? msg("The threads changed just now, so nothing has started. Check the list and try again.")
      : typeof error?.message === "string" && error.message !== ""
        ? error.message
        : msg("The threads could not be moved.");
  };

  /** Follows a move this app started, and makes what arrived over a limited link the user's own. */
  const adoptOnceDone = (registry: AtomRegistry.AtomRegistry, id: string) => {
    const asked = new Set<string>();
    const readyAtom = Atom.make((get): ReadonlyArray<ScopedThreadRef> | null => {
      const jobs = get(allJobsAtom);
      const job = [...jobs.values()].flat().find(({ plan }) => plan.id === id);
      const move = job === undefined ? null : moveOf(jobs, job);
      if (move === null || isUnfinished(move)) return [];
      const places = get(placesAtom);
      const there = places.find(
        ({ environmentId }) => environmentId === move.plan.destination.environmentId,
      );
      if (there === undefined) return null;
      const arrived = [...move.parts.values()].flatMap(({ job }) =>
        job.threads.flatMap(({ to }) => (to === undefined ? [] : [to])),
      );
      const waiting = arrived.filter(({ threadId }) => {
        const shell = there.threads.find(({ id }) => id === threadId);
        return shell !== undefined && threadAwaitsAdoption(shell);
      });
      if (waiting.length === 0) return null;
      // Until each names its parent's new place, only the link that brought it may tell it.
      const behind = new Set(
        move.plan.threads.filter(({ moves }) => moves).map((thread) => threadKey(thread)),
      );
      const isLate = waiting.some(({ threadId }) => {
        const shell = there.threads.find(({ id }) => id === threadId);
        return shell?.delegatedFrom != null && behind.has(threadKey(shell.delegatedFrom));
      });
      return isLate ? [] : waiting;
    });
    let stop = () => {};
    const run = (ready: ReadonlyArray<ScopedThreadRef> | null) => {
      if (ready === null) return stop();
      for (const { environmentId, threadId } of ready) {
        if (asked.has(threadId)) continue;
        asked.add(threadId);
        void input.adopt(registry, { environmentId, input: { threadId } });
      }
    };
    stop = registry.subscribe(readyAtom, run);
    run(registry.get(readyAtom));
  };

  /** What an agent's request asks for, until its dialog is on screen. */
  const suggestions = new Map<string, Suggested>();
  /** One open dialog. */
  const open = (
    root: ScopedThreadRef,
    suggested: Suggested = suggestions.get(threadKey(root)) ?? {},
  ) => {
    const rootTree = treeOf(root);
    const destinationAtom = Atom.make<EnvironmentId | null>(suggested.destination ?? null);
    const choiceAtom = Atom.make<FamilyMoveChoice>(suggested.choice ?? "machine");
    const pickedAtom = Atom.make<Picked | null>(null);
    const projectsAtom = Atom.make<ReadonlyMap<string, ProjectId>>(new Map());
    const errorAtom = Atom.make<FamilyText | null>(null);
    const startingAtom = Atom.make(false);
    const startedAtom = Atom.make<string | null>(null);
    /** The user is asked whether to end the running turns. Each time is an object of its own. */
    const askingAtom = Atom.make<object | null>(null);
    /** Moves the user left with "Choose again", and those before them. */
    const leftAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
    /** The tree as the user first saw it. */
    const openedAtom = Atom.make<ReadonlyMap<string, string> | null>(null);

    const optionsAtom = input.optionsAtom({
      environmentId: root.environmentId,
      input: { threadId: root.threadId },
    });
    const targetAtom = Atom.make((get) => {
      const options = AsyncResult.getOrElse(get(optionsAtom), () => null)?.options ?? [];
      const picked = get(destinationAtom);
      // What the user or the agent named never turns into another machine by itself.
      const target =
        picked !== null
          ? options.find(({ environmentId }) => environmentId === picked)
          : (defaultHandoffTarget(options, picked) ??
            options.find(({ reason }) => reason === null) ??
            options[0]);
      return target === undefined
        ? null
        : { environmentId: target.environmentId, label: target.label };
    });

    /** What is asked about threads, by machine: a quick answer, and one that takes longer. */
    const asksAbout = (nodes: ReadonlyArray<FamilyNode>, destination: EnvironmentId) => {
      const byMachine = new Map<EnvironmentId, Array<ThreadId>>();
      for (const { ref } of nodes) {
        const ids = byMachine.get(ref.environmentId);
        if (ids === undefined) byMachine.set(ref.environmentId, [ref.threadId]);
        else ids.push(ref.threadId);
      }
      return [...byMachine].flatMap(([environmentId, ids]) =>
        Array.from({ length: Math.ceil(ids.length / INSPECTED_AT_ONCE) }, (_, part) => {
          const from = part * INSPECTED_AT_ONCE;
          const threadIds = ids.slice(from, from + INSPECTED_AT_ONCE);
          const ask = (leaves: boolean) =>
            inspectAtom({ environmentId, input: { destination, threadIds, leaves } });
          return {
            environmentId,
            quick: ask(false),
            // One that is there already is only asked what is under it.
            slow: environmentId === destination ? null : ask(true),
          };
        }),
      );
    };
    const isReady = ({ place }: FamilyNode) => place === "ready";
    /** The tree with what the servers know of other machines, and all that was asked for it. */
    const askedAtom = Atom.make((get) => {
      const target = get(targetAtom);
      const places = get(placesAtom);
      const recorded = get(input.subagentsAtom(root))?.subagents;
      const elsewhere = new Map<string, FamilyMoveElsewhere>();
      const asks: Array<ReturnType<typeof asksAbout>[number]> = [];
      const asked = new Set<string>();
      let nodes = get(rootTree);
      // Below a thread on another machine there can be one this app sees, so it is asked as well.
      while (target !== null) {
        const next = nodes.filter((node) => isReady(node) && !asked.has(node.key));
        if (next.length === 0) break;
        for (const { key } of next) asked.add(key);
        const more = asksAbout(next, target.environmentId);
        asks.push(...more);
        for (const { environmentId, quick } of more)
          for (const answer of AsyncResult.getOrElse(get(quick), () => []))
            if (answer.elsewhere !== undefined) {
              elsewhere.set(
                threadKey({ environmentId, threadId: answer.threadId }),
                answer.elsewhere,
              );
            }
        nodes = familyTree(places, root, recorded, elsewhere);
      }
      return { nodes, asks, elsewhere };
    });
    /** Those a server named before this app saw them itself, and what is below them. */
    const namedAtom = Atom.make((get): ReadonlySet<string> => {
      const { nodes, elsewhere } = get(askedAtom);
      const said = new Set(
        [...elsewhere.values()].flatMap(({ threads }) => threads.map(threadKey)),
      );
      const now = new Set<string>();
      for (const { key, parent, elsewhere: isUnseen } of nodes)
        if (
          (isUnseen !== undefined && said.has(key)) ||
          (parent !== null && now.has(threadKey(parent)))
        )
          now.add(key);
      return new Set([...(Option.getOrNull(get.self<ReadonlySet<string>>()) ?? []), ...now]);
    });
    const inspectionAtom = Atom.make((get) => {
      const answers = new Map<string, FamilyMoveInspected>();
      const failed = new Map<EnvironmentId, string>();
      for (const { environmentId, quick: quickAtom, slow: slowAtom } of get(askedAtom).asks) {
        const quick = get(quickAtom);
        if (quick._tag === "Failure") {
          const error = Cause.squash(quick.cause);
          failed.set(environmentId, error instanceof Error ? error.message : "");
        }
        const slow = slowAtom === null ? null : AsyncResult.getOrElse(get(slowAtom), () => null);
        for (const one of slow ?? AsyncResult.getOrElse(quick, () => []))
          answers.set(threadKey({ environmentId, threadId: one.threadId }), one);
      }
      return { answers, failed };
    });

    const rowStatesAtom = Atom.make((get): ReadonlyArray<FamilyRowState> => {
      const target = get(targetAtom);
      const { nodes } = get(askedAtom);
      if (target === null) return [];
      const { answers, failed } = get(inspectionAtom);
      return familyRows({
        nodes,
        destination: target.environmentId,
        inspected: answers,
        failed,
        projects: get(projectsAtom),
        choice: get(choiceAtom),
        picked: picksIn(nodes, get(pickedAtom)),
      });
    });
    const sameMachine = (nodes: ReadonlyArray<FamilyNode>): ReadonlySet<string> =>
      new Set(
        nodes
          .filter(({ ref }) => ref.environmentId === nodes[0]?.ref.environmentId)
          .map(({ key }) => key),
      );
    const picksIn = (
      nodes: ReadonlyArray<FamilyNode>,
      picked: Picked | null,
    ): ReadonlySet<string> => {
      const { keys, byUser } = picked ?? { keys: sameMachine(nodes), byUser: new Set<string>() };
      return new Set(
        nodes
          .filter(({ key, unsure }) => (unsure === undefined ? keys : byUser).has(key))
          .map(({ key }) => key),
      );
    };

    /** While this dialog is open, a machine that is away or not heard yet stays as last seen. */
    const seenJobsAtom = Atom.make(
      (get): Jobs => new Map([...(Option.getOrNull(get.self<Jobs>()) ?? []), ...get(allJobsAtom)]),
    );
    const moveAtom = Atom.make((get): Move | null => {
      const left = get(leftAtom);
      const started = get(startedAtom);
      // Once shown, a move stays until the user leaves it: over, stopped, or its machine gone.
      const last = Option.getOrNull(get.self<Move | null>());
      const before = last === null || left.has(last.plan.id) ? null : last;
      const move = familyMoveOf(get(seenJobsAtom), root, started, left);
      if (move === null) return before;
      return isUnfinished(move) ||
        hasFailed(move) ||
        started === move.plan.id ||
        before?.plan.id === move.plan.id
        ? move
        : before;
    });
    /** Read by the view all the time, or what the user chose is dropped while a move shows. */
    const sessionAtoms: ReadonlyArray<Atom.Atom<unknown>> = [
      destinationAtom,
      choiceAtom,
      pickedAtom,
      projectsAtom,
      errorAtom,
      startingAtom,
      startedAtom,
      askingAtom,
      leftAtom,
      openedAtom,
    ];

    const chooseView = (get: Atom.AtomContext): FamilyMoveView => {
      const options = get(optionsAtom);
      const { nodes, asks, elsewhere } = get(askedAtom);
      const target = get(targetAtom);
      const [first] = nodes;
      if (first === undefined || (options._tag !== "Success" && options._tag !== "Failure"))
        return { kind: "loading" };
      const states = get(rowStatesAtom);
      const choice = get(choiceAtom);
      const { answers } = get(inspectionAtom);
      const place = target?.label ?? "";
      const opened = get(openedAtom);
      // What a server adds is late, not new.
      const seen = new Set(get(rootTree).map(({ key }) => key));
      const current = new Set([...seen, ...nodes.map(({ key }) => key)]);
      const named = get(namedAtom);
      const pausing = get(pausingAtom);
      const isNew = (key: string) =>
        opened !== null && seen.has(key) && !opened.has(key) && !named.has(key);
      const added = nodes.filter(({ key }) => isNew(key)).length;
      const gone = [...(opened ?? [])]
        .filter(([key]) => !current.has(key))
        .flatMap(([, title]) => (title === "" ? [] : [title]));

      const byKey = new Map(nodes.map((node) => [node.key, node]));
      const parentOf = ({ parent }: FamilyNode) =>
        parent === null ? undefined : byKey.get(threadKey(parent));
      const goingKeys = new Set(states.flatMap(({ node, goes }) => (goes ? [node.key] : [])));
      /** Stays while its parent goes, and the machine its parent leaves cannot tell it. */
      const losesParent = (node: FamilyNode) =>
        node.elsewhere?.linked === false && goingKeys.has(parentOf(node)?.key ?? "");

      const rows = states.map((state): FamilyMoveRow => {
        const { node, goes, obstacle } = state;
        const { ref, key, depth, title, isLead, machine, status } = node;
        const isInChoice =
          node.elsewhere !== undefined ||
          choice === "own" ||
          choice === "everywhere" ||
          (choice === "machine" && ref.environmentId === first.ref.environmentId) ||
          (choice === "thread" && node === first);
        const unconfirmed =
          node.unsure !== undefined && isInChoice ? byKey.get(node.unsure) : undefined;
        const couldPick =
          unconfirmed !== undefined &&
          (obstacle === null ||
            (choice !== "own" && (obstacle === "checking" || obstacle === "project")));
        const why = isInChoice && !couldPick ? familyObstacleLabel(state, place) : null;
        return withLabel({
          key,
          environmentId: ref.environmentId,
          depth,
          title: titleText(title),
          isLead,
          machine,
          to: goes ? place : null,
          status: staysSomewhere(machine),
          tone: goes ? "plain" : "muted",
          lines: [
            ...(isNew(key) ? [msg("New since you opened this.")] : []),
            ...(!goes || status === "idle"
              ? []
              : pausing.has(ref.environmentId)
                ? [
                    status === "working"
                      ? msg("Working. The move waits until its turn ends.")
                      : msg("Waits for your answer. The move waits until its turn ends."),
                  ]
                : [
                    status === "working"
                      ? msg("Working. Moves when its turn ends.")
                      : msg("Waits for your answer. Moves when its turn ends."),
                  ]),
            ...(goes ? leavesLines(answers.get(key)?.leaves, machine) : []),
            ...(why === null ? [] : [why]),
            ...(unconfirmed === undefined ? [] : [unsureLine(node, unconfirmed)]),
            ...(couldPick && !goes ? [msg("So it stays unless you choose it.")] : []),
            ...(losesParent(node)
              ? [
                  msg`Its link to ${{ parent: parentOf(node)!.title }} may not be updated, because ${{ from: parentOf(node)!.machine }} can’t change anything on its machine.`,
                ]
              : []),
          ],
          isNew: isNew(key),
          check: choice === "own" ? { checked: goes, disabled: obstacle !== null } : null,
          canRetry: false,
        });
      });

      const countOf = (id: FamilyMoveChoice, destination: EnvironmentId) =>
        familyRows({
          nodes,
          destination,
          inspected: answers,
          failed: get(inspectionAtom).failed,
          projects: get(projectsAtom),
          choice: id,
          picked: picksIn(nodes, get(pickedAtom)),
        }).filter(({ goes }) => goes).length;
      const onMachine = sameMachine(nodes).size;
      const totals = { thread: 1, machine: onMachine, everywhere: nodes.length, own: nodes.length };
      const labels: Record<FamilyMoveChoice, FamilyText> = {
        thread: first.isLead ? msg("Just this lead") : msg("Just this thread"),
        machine: msg`Also its threads on ${{ machine: first.machine }}`,
        everywhere: msg("All its threads, everywhere"),
        own: msg("Choose threads"),
      };

      const going = states.filter(({ goes }) => goes);
      const topStaying = states.filter(
        ({ node, goes }) => !goes && goingKeys.has(parentOf(node)?.key ?? "") && !losesParent(node),
      );
      const stillReport = topStaying.filter(({ node }) => node.elsewhere?.confirmed !== false);
      const [only] = stillReport;
      const unlinked =
        target === null ? [] : unlinkedMachines(get, target.environmentId, topStaying);
      const unsureMachines = new Set(
        topStaying.flatMap(({ node }) =>
          node.elsewhere?.confirmed === false ? [node.machine] : [],
        ),
      );
      const waitsHere = get(input.outboxKeysAtom);
      const unsent = going.filter(({ node }) => waitsHere.has(node.key));
      const seenProjects = new Set<string>();
      const projects = states.flatMap(({ node, obstacle, projectId }): Array<FamilyMoveProject> => {
        const answer = answers.get(node.key);
        if (answer?.needsProject !== true || (obstacle !== null && obstacle !== "project"))
          return [];
        const key = familyProjectKey(node.ref.environmentId, answer.projectId);
        const isUsed =
          choice === "own" ||
          (node.unsure === undefined &&
            (choice === "everywhere" || node.ref.environmentId === first.ref.environmentId));
        if (seenProjects.has(key) || !isUsed) return [];
        seenProjects.add(key);
        return [{ key, threadRef: node.ref, machine: node.machine, projectId }];
      });
      const quickAnswers = asks.map(({ environmentId, quick }) => ({
        environmentId,
        answer: get(quick),
      }));
      const stillAsked = new Set(
        quickAnswers.flatMap(({ environmentId, answer }) =>
          answer._tag === "Initial" ? [environmentId] : [],
        ),
      );
      // What is under it does not matter for one that goes alone. The servers still compare.
      const isChecking =
        (choice !== "thread" && stillAsked.size > 0) ||
        states.some(
          ({ obstacle, node }) =>
            obstacle === "checking" &&
            (choice !== "thread" || node === first) &&
            (choice !== "machine" || node.ref.environmentId === first.ref.environmentId),
        );
      const starting = get(startingAtom);
      return {
        kind: "choose",
        destinations: (AsyncResult.getOrElse(options, () => null)?.options ?? []).map(
          ({ environmentId, label }) => ({ environmentId, label }),
        ),
        destination: target,
        choices: CHOICES.map((id) => ({
          id,
          label: labels[id],
          count: target === null ? null : ofLabel(countOf(id, target.environmentId), totals[id]),
          selected: id === choice,
        })),
        rows,
        projects,
        changed:
          added === 0 && gone.length === 0
            ? null
            : (m) =>
                [
                  m(msg("The threads changed since you opened this.")),
                  ...(added === 0
                    ? []
                    : [
                        m(
                          msg`${plural(added, {
                            one: part`${{ count: added }} is new.`,
                            other: part`${{ count: added }} are new.`,
                          })}`,
                        ),
                      ]),
                  ...(gone.length === 0
                    ? []
                    : [m(msg`No longer here: ${{ titles: gone.join(", ") }}.`)]),
                ].join(" "),
        notes: [
          ...pauseNote(going, pausing),
          // Before the first thread is checked, its row says so.
          ...(stillAsked.size === 0 || states[0]?.obstacle === "checking"
            ? []
            : [
                msg`Still asking ${{ machines: machineNames(get, stillAsked) }} about the threads there…`,
              ]),
          ...(stillReport.length === 0
            ? []
            : stillReport.length === 1 && choice !== "own" && only!.node.title !== ""
              ? [
                  msg`${{ title: only!.node.title }} stays, and still reports to ${{ parent: parentOf(only!.node)?.title ?? "" }}.`,
                ]
              : [msg("Threads that stay keep reporting to their lead.")]),
          ...unlinked.map((machine) =>
            unsureMachines.has(machine)
              ? msg`${{ place }} is not linked with ${{ machine }}. Threads there that still belong here can report, but only while ${{ from: first.machine }} is on, and their lead cannot steer them.`
              : msg`${{ place }} is not linked with ${{ machine }}. Threads there can still report, but only while ${{ from: first.machine }} is on, and their lead cannot steer them.`,
          ),
          ...(first.lost === undefined
            ? []
            : [
                msg`Not shown: ${{ titles: first.lost.join(", ") }}. The link to the parent thread is outdated there, or names a machine this app can’t see.`,
              ]),
          ...(target === null ? [] : unseenNotes(get, nodes, quickAnswers, elsewhere)),
          going.length === 1
            ? msg(
                "The moved thread gets a new thread ID. Rights that other tools gave the old ID do not carry over.",
              )
            : msg(
                "The moved threads get new thread IDs. Rights that other tools gave the old IDs do not carry over.",
              ),
        ],
        error:
          options._tag === "Failure"
            ? failureText(options)
            : unsent.length > 0
              ? msg`A message to ${{ title: unsent[0]!.node.title }} is still waiting to send from this device. Send or discard it first.`
              : target === null && get(destinationAtom) !== null
                ? msg("The machine chosen for this move is not linked. Choose another one.")
                : get(errorAtom),
        action: {
          label:
            target === null
              ? msg("Move threads")
              : msg`${plural(going.length, {
                  one: part`Move ${{ count: going.length }} thread to ${{ place }}`,
                  other: part`Move ${{ count: going.length }} threads to ${{ place }}`,
                })}`,
          enabled:
            target !== null && going.length > 0 && unsent.length === 0 && !starting && !isChecking,
        },
        starting,
      };
    };

    const pauseNote = (
      going: ReadonlyArray<FamilyRowState>,
      pausing: ReadonlySet<EnvironmentId>,
    ): ReadonlyArray<FamilyText> => {
      const from = new Map(going.map(({ node }) => [node.ref.environmentId, node.machine]));
      const that = [...from].filter(([environmentId]) => pausing.has(environmentId));
      return that.length === 0
        ? []
        : from.size > 1
          ? [
              msg`Threads on ${{ machines: that.map(([, machine]) => machine).join(", ") }} pause first: each finishes its current turn and starts no new one. Once all on a machine are quiet, they move and carry on there.`,
            ]
          : going.length === 1
            ? [
                msg(
                  "The thread pauses first: it finishes its current turn and starts no new one. Then it moves and carries on there.",
                ),
              ]
            : [
                msg(
                  "These threads pause first: each finishes its current turn and starts no new one. Once all are quiet, they move and carry on there.",
                ),
              ];
    };

    const machineNames = (get: Atom.AtomContext, ids: ReadonlySet<EnvironmentId>) =>
      get(placesAtom)
        .filter(({ environmentId }) => ids.has(environmentId))
        .map(({ machine }) => machine)
        .join(", ");

    /** Where the family may have more threads than the list shows. */
    const unseenNotes = (
      get: Atom.AtomContext,
      nodes: ReadonlyArray<FamilyNode>,
      quickAnswers: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly answer: AsyncResult.AsyncResult<ReadonlyArray<FamilyMoveInspected>, unknown>;
      }>,
      elsewhere: ReadonlyMap<string, FamilyMoveElsewhere>,
    ): ReadonlyArray<FamilyText> => {
      const places = new Map(get(placesAtom).map((place) => [place.environmentId, place]));
      const unasked = new Map(
        [...elsewhere.values()]
          .flatMap((one) => one.unasked)
          .filter(({ environmentId }) => places.get(environmentId)?.connected !== true)
          .map(({ environmentId, machine }) => [environmentId, machine]),
      );
      const older = new Set(
        nodes.filter(({ place }) => place === "old").map(({ machine }) => machine),
      );
      let isSilent = [...unasked.values()].includes("");
      for (const { environmentId, answer } of quickAnswers) {
        if (answer._tag === "Failure") isSilent = true;
        if (answer._tag !== "Success") continue;
        if (answer.value.some((one) => one.elsewhere === undefined))
          older.add(places.get(environmentId)?.machine ?? "");
      }
      const machines = [...new Set(unasked.values())].filter((machine) => machine !== "");
      return [
        ...(machines.length === 0
          ? []
          : [
              msg`There may be more threads on ${{ machines: machines.join(", ") }}, which this app can’t see.`,
            ]),
        ...(older.size === 0
          ? []
          : [
              msg`There may be more threads on other machines. To see them here, update T3 Code on ${{ machines: [...older].join(", ") }}.`,
            ]),
        ...(isSilent && machines.length === 0 && older.size === 0
          ? [msg("There may be more threads on other machines, which this app can’t see.")]
          : []),
      ];
    };

    /** Machines of threads that stay, which the new place could not reach. */
    const unlinkedMachines = (
      get: Atom.AtomContext,
      destination: EnvironmentId,
      staying: ReadonlyArray<FamilyRowState>,
    ): ReadonlyArray<string> => {
      if (get(input.connectionPhaseAtom(destination)) !== "connected") return [];
      const names = AsyncResult.getOrElse(
        get(input.linkNamesAtom({ environmentId: destination, input: {} })),
        () => null,
      );
      if (names === null) return [];
      const linked = new Set(names.links.map(({ environmentId }) => environmentId));
      return [
        ...new Set(
          staying
            .filter(
              ({ node }) =>
                node.machine !== "" &&
                node.ref.environmentId !== destination &&
                !linked.has(node.ref.environmentId),
            )
            .map(({ node }) => node.machine),
        ),
      ];
    };

    /** `answered`: the question that had nothing left to ask. It does not come back by itself. */
    type Shown = { readonly view: FamilyMoveView; readonly answered: object | null };
    const shownAtom = Atom.make((get): Shown => {
      const asked = get(askingAtom);
      const answered = Option.getOrNull(get.self<Shown>())?.answered ?? null;
      for (const atom of sessionAtoms) get(atom);
      const move = get(moveAtom);
      if (move === null) return { view: chooseView(get), answered };
      const connected = get(connectedAtom);
      const rootState = stateIn(move, move.plan.root);
      const at = rootState?.to ?? move.plan.root;
      // What the servers said of other machines stays in the plan, and holds what is below it.
      const planned = move.plan.threads.flatMap(({ parent, ...thread }) =>
        parent === null ? [] : [{ ...thread, parent, linked: true }],
      );
      const nodes = familyTree(
        get(placesAtom),
        at,
        get(input.subagentsAtom(at))?.subagents,
        new Map([
          ["", { threads: planned, answered: planned.map(({ environmentId }) => environmentId) }],
        ]),
      );
      const view = familyProgress({
        move,
        nodes,
        isConnected: (environmentId) => connected.has(environmentId),
        now: get(nowAtom),
        error: get(errorAtom),
        isAsking: asked !== null && asked !== answered,
      });
      return { view, answered: view.confirm === null ? asked : answered };
    });
    const viewAtom = Atom.make((get): FamilyMoveView => get(shownAtom).view);

    /** Every machine checks first, so that none begins when another one refuses. */
    const send = async (registry: AtomRegistry.AtomRegistry, plan: FamilyMovePlan) => {
      const machines = [...new Set(plan.threads.map(({ environmentId }) => environmentId))].filter(
        (environmentId) => {
          const place = registry.get(placesAtom).find((one) => one.environmentId === environmentId);
          return (
            place?.connected === true &&
            place.able &&
            environmentId !== plan.destination.environmentId
          );
        },
      );
      const leaving = machines.filter((environmentId) =>
        plan.threads.some((thread) => thread.moves && thread.environmentId === environmentId),
      );
      for (const [check, asked] of [
        [true, machines],
        [false, leaving],
      ] as const) {
        const results = await Promise.all(
          asked.map((environmentId) =>
            server.start(registry, { environmentId, input: { plan, check } }),
          ),
        );
        const failed = results.find(({ _tag }) => _tag === "Failure");
        if (failed !== undefined) return failureText(failed);
      }
      return null;
    };

    const act = async (
      registry: AtomRegistry.AtomRegistry,
      run: () => Promise<FamilyText | null>,
    ) => {
      if (registry.get(startingAtom)) return;
      registry.set(startingAtom, true);
      registry.set(errorAtom, null);
      try {
        registry.set(errorAtom, await run());
      } finally {
        registry.set(startingAtom, false);
      }
    };

    /**
     * Once the dialog is on screen, and again when it shows the choices. What the agent suggested
     * is this dialog's now. Keeps the tree the user sees first, to name what changes after it.
     */
    const remember = (registry: AtomRegistry.AtomRegistry, kind: FamilyMoveView["kind"]) => {
      suggestions.delete(threadKey(root));
      if (registry.get(openedAtom) !== null || kind !== "choose") return;
      const nodes = registry.get(rootTree);
      if (nodes.length > 0)
        registry.set(openedAtom, new Map(nodes.map(({ key, title }) => [key, title])));
    };

    /** Says one thing to every machine that has a part of the move. */
    const tellAll = (
      registry: AtomRegistry.AtomRegistry,
      tell: Command<{ readonly id: string }>,
      hears: (part: Part) => boolean,
    ) =>
      act(registry, async () => {
        const move = registry.get(moveAtom);
        if (move === null) return null;
        const connected = registry.get(connectedAtom);
        const results = await Promise.all(
          [...move.parts]
            .filter(([environmentId, part]) => connected.has(environmentId) && hears(part))
            .map(([environmentId]) =>
              tell(registry, { environmentId, input: { id: move.plan.id } }),
            ),
        );
        const failed = results.find(({ _tag }) => _tag === "Failure");
        return failed === undefined ? null : failureText(failed);
      });

    return {
      viewAtom,
      remember,
      setDestination: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
        registry.set(errorAtom, null);
        registry.set(destinationAtom, environmentId);
      },
      setChoice: (registry: AtomRegistry.AtomRegistry, choice: FamilyMoveChoice) => {
        registry.set(errorAtom, null);
        registry.set(choiceAtom, choice);
      },
      toggle: (registry: AtomRegistry.AtomRegistry, key: string) => {
        const { nodes } = registry.get(askedAtom);
        const before = registry.get(pickedAtom);
        const keys = new Set(before?.keys ?? sameMachine(nodes));
        const byUser = new Set(before?.byUser);
        const isPicked = picksIn(nodes, before).has(key);
        for (const all of [keys, byUser]) {
          if (isPicked) all.delete(key);
          else all.add(key);
        }
        registry.set(pickedAtom, { keys, byUser });
      },
      setProject: (registry: AtomRegistry.AtomRegistry, key: string, projectId: ProjectId) =>
        registry.set(projectsAtom, new Map([...registry.get(projectsAtom), [key, projectId]])),
      start: (registry: AtomRegistry.AtomRegistry) =>
        act(registry, async () => {
          const target = registry.get(targetAtom);
          const states = registry.get(rowStatesAtom);
          const [first] = states;
          if (target === null || first === undefined) return null;
          const plan: FamilyMovePlan = {
            id: input.newId(),
            root: first.node.ref,
            destination: target,
            choice: registry.get(choiceAtom),
            threads: states.map(({ node, goes, projectId }) => ({
              ...node.ref,
              title: node.title,
              machine: node.machine,
              parent: node.parent,
              pointer: node.pointer,
              isLead: node.isLead,
              moves: goes,
              ...(node.elsewhere?.confirmed === false ? { unconfirmed: true } : {}),
              ...(projectId === undefined ? {} : { projectId }),
              ...(suggested.turnItemId === undefined || node !== first.node
                ? {}
                : { turnItemId: suggested.turnItemId }),
            })),
          };
          // Set first, so that the dialog follows the move even when one machine's answer is lost.
          registry.set(startedAtom, plan.id);
          registry.set(destinationAtom, target.environmentId);
          const failed = await send(registry, plan);
          adoptOnceDone(registry, plan.id);
          return failed;
        }),
      /** Gives machines their part that never got it. */
      startRest: (registry: AtomRegistry.AtomRegistry) =>
        act(registry, async () => {
          const move = registry.get(moveAtom);
          return move === null ? null : send(registry, move.plan);
        }),
      stop: (registry: AtomRegistry.AtomRegistry) => tellAll(registry, server.stop, () => true),
      /** Asks whether to end the running turns, or takes that back. */
      askCut: (registry: AtomRegistry.AtomRegistry, isAsking: boolean) =>
        registry.set(askingAtom, isAsking ? {} : null),
      cut: (registry: AtomRegistry.AtomRegistry) => {
        registry.set(askingAtom, null);
        return tellAll(registry, server.stopTurns, ({ job }) => job.pauses === true);
      },
      retry: (registry: AtomRegistry.AtomRegistry, key: string) =>
        act(registry, async () => {
          const move = registry.get(moveAtom);
          const thread = move?.plan.threads.find((one) => threadKey(one) === key);
          if (move === null || thread === undefined) return null;
          const { environmentId, threadId } = thread;
          return failureText(
            await server.retry(registry, { environmentId, input: { id: move.plan.id, threadId } }),
          );
        }),
      chooseAgain: (registry: AtomRegistry.AtomRegistry) => {
        const move = registry.get(moveAtom);
        if (move === null) return;
        const { plan } = move;
        const jobs = registry.get(seenJobsAtom);
        const running = runningIn(jobs);
        if (running.has(plan.id)) return;
        registry.set(errorAtom, null);
        registry.set(askingAtom, null);
        registry.set(destinationAtom, plan.destination.environmentId);
        // What it is compared with is the family as it is now.
        registry.set(openedAtom, null);
        registry.set(pickedAtom, null);
        if (
          plan.choice === "own" ||
          stateIn(move, plan.root)?.state === "moved" ||
          plan.root.environmentId === plan.destination.environmentId
        ) {
          // Once the lead is on another machine, the choices by machine mean something else.
          registry.set(choiceAtom, "own");
          const keys = new Set(
            plan.threads
              .filter((thread) => thread.moves && stateIn(move, thread)?.state !== "moved")
              .map(threadKey),
          );
          registry.set(pickedAtom, { keys, byUser: keys });
        }
        // The user may have repaired what kept a thread here. Before the choices show, which ask too.
        const ready = registry.get(rootTree).filter(isReady);
        for (const { quick, slow } of asksAbout(ready, plan.destination.environmentId)) {
          registry.refresh(quick);
          if (slow !== null) registry.refresh(slow);
        }
        const over = [...jobs.values()]
          .flat()
          .flatMap((job) => (running.has(job.plan.id) ? [] : [job.plan.id]));
        registry.set(leftAtom, new Set([...registry.get(leftAtom), ...over, plan.id]));
      },
    };
  };

  return {
    open,
    /** The next dialog of this thread starts with what the agent asked for. */
    suggest: (ref: ScopedThreadRef, suggested: Suggested) =>
      suggestions.set(threadKey(ref), suggested),
    /** Whether the family dialog has more to offer than the one for a single thread. */
    hasFamilyAtom: Atom.family((key: string) => {
      const ref = JSON.parse(key) as ScopedThreadRef;
      return Atom.make((get) => {
        const place = get(placesAtom).find(
          ({ environmentId }) => environmentId === ref.environmentId,
        );
        if (place?.able !== true) return false;
        // Only a server may know of a lead's threads, and it is asked once the dialog is open.
        return isFamily(get(treeOf(ref))) || familyMoveOf(get(allJobsAtom), ref) !== null;
      });
    }),
  };
}

export type FamilyMoves = ReturnType<typeof createFamilyMoves>;
export type FamilyMoveSession = ReturnType<FamilyMoves["open"]>;
export const familyKey = ({ environmentId, threadId }: ScopedThreadRef) =>
  JSON.stringify({ environmentId, threadId });
