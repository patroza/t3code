/** Fork: what is going on across all leads and machines, below what needs the user. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import { connectionListStatus, type EnvironmentPresentation } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import type { LeadProjectIndex } from "./leadRow.ts";
import {
  LEAD_CHILD_GROUPS,
  leadActivityLabel,
  type LeadChild,
  leadChildBlock,
  leadChildMerge,
  leadChildPresentation,
  type LeadChildReason,
  type LeadChildState,
  leadStatus,
} from "./leadThreads.ts";
import { type EnvironmentThreadShell, presentThreadShell } from "./models.ts";
import { shortProjectTitles } from "./projectShortcuts.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export interface OverviewRow extends Pick<
  LeadChild,
  "thread" | "title" | "mark" | "reason" | "receded" | "machine"
> {
  /** Null for a lead, whose row shows the pictures of its projects. */
  readonly project: ScopedProjectRef | null;
  /** When it finished. */
  readonly at: string | null;
  /** Until when the user put it away. */
  readonly until: string | null;
}

export interface OverviewMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: LeadChildReason;
  /** Known from before, so without what they do. */
  readonly leads: ReadonlyArray<Pick<OverviewRow, "thread" | "title">>;
}

export interface Overview {
  readonly blocked: ReadonlyArray<OverviewRow>;
  readonly leads: ReadonlyArray<OverviewRow>;
  readonly finished: ReadonlyArray<OverviewRow>;
  readonly machines: ReadonlyArray<OverviewMachine>;
  /** A machine is still connecting for the first time, so more can follow. */
  readonly loading: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** A longer group shows this many rows until the user asks for the rest. */
export const OVERVIEW_GROUP_SIZE = 10;

export const OVERVIEW_GROUPS: ReadonlyArray<{
  readonly key: "blocked" | "leads" | "finished";
  readonly label: Msg | string;
}> = [
  { key: "blocked", label: msg({ context: "threads that cannot go on" })`Blocked` },
  { key: "leads", label: msg("Leads") },
  { key: "finished", label: msg("Finished in the last 24 hours") },
];
export const OVERVIEW_MACHINES_LABEL: Msg | string = msg("Machines that can't be reached");

const groupLabel = (state: LeadChildState) =>
  LEAD_CHILD_GROUPS.find((group) => group.state === state)!.label;
const READY_LABEL = groupLabel("ready");
const WORKING_LABEL = groupLabel("working");
const SETTLED_LABEL = groupLabel("settled");

export const isOverviewEmpty = ({ blocked, leads, finished, machines }: Overview): boolean =>
  blocked.length + leads.length + finished.length + machines.length === 0;

/** The second line of a row. */
export function overviewDetails(
  row: OverviewRow,
  projects: LeadProjectIndex,
  resolve: M,
  formatTime: (iso: string) => string,
): string {
  const { reason, until, machine, project } = row;
  const title = project && projects.get(`${project.environmentId}:${project.projectId}`)?.title;
  return [
    until === null
      ? reason?.(resolve)
      : until === INDEFINITE_SNOOZE_UNTIL
        ? resolve(msg({ context: "thread status" })`Snoozed`)
        : resolve(msg`Snoozed until ${{ time: formatTime(until) }}`),
    title && shortProjectTitles([title])[0],
    machine,
  ]
    .filter(Boolean)
    .join(" · ");
}

const byTitle = (left: { readonly title: string }, right: { readonly title: string }) =>
  left.title.localeCompare(right.title);

const reasonText = (reason: LeadChildReason | null) => reason?.(mSource);
const signature = ({ blocked, leads, finished, machines, loading }: Overview) =>
  JSON.stringify([
    [blocked, leads, finished].map((rows) =>
      rows.map((row) => ({ ...row, reason: reasonText(row.reason) })),
    ),
    machines.map((machine) => ({ ...machine, status: reasonText(machine.status) })),
    loading,
  ]);

export function createOverviewAtom(input: {
  readonly presentationsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "entry" | "connection">>
  >;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly leadThreads: {
    readonly enabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
    readonly countsAtom: (ref: ScopedThreadRef) => Atom.Atom<Record<LeadChildState, number>>;
    readonly askingThreadsAtom: Atom.Atom<ReadonlySet<string>>;
  };
}): Atom.Atom<Overview> {
  /** From thread rows alone, like the lead's row in the thread list: opening this loads no thread. */
  const leadRow = (
    get: Atom.AtomContext,
    thread: ScopedThreadRef,
    shell: OrchestrationV2ThreadShell,
  ) => {
    const own = leadChildPresentation(thread.environmentId, shell);
    const counts = get(input.leadThreads.countsAtom(thread));
    const row = get(input.threadShellAtom(thread));
    const activity = own.mark === "working" ? WORKING_LABEL : leadActivityLabel(row);
    const { needsYou, label } = leadStatus(counts, activity, row);
    const works = counts.working > 0 || own.state === "working";
    const ready = counts.ready > 0 || own.state === "ready";
    const mark: LeadChild["mark"] = needsYou
      ? "needs-you"
      : works
        ? counts.working > 0
          ? "working"
          : own.mark
        : ready
          ? "ready"
          : "done";
    const says =
      needsYou || works ? [label, ...(ready ? [READY_LABEL] : [])] : [ready ? READY_LABEL : label];
    const reason: LeadChildReason = (resolve) => says.map((text) => resolve(text)).join(" · ");
    return { mark, reason, works, receded: !needsYou && !ready && !works };
  };

  return Atom.make((get): Overview => {
    // oxlint-disable-next-line effecttsgo/global-date -- compared with times shown to the viewer
    const now = Date.now();
    let changesAt = Number.POSITIVE_INFINITY;
    const until = (at: number) => {
      if (at > now) changesAt = Math.min(changesAt, at);
      return at > now;
    };
    const presentations = [...get(input.presentationsAtom)].filter(
      ([, { entry }]) => entry.enabled,
    );
    const asking = get(input.leadThreads.askingThreadsAtom);
    const blocked: Array<OverviewRow & { readonly changedAt: number }> = [];
    const leads: Array<OverviewRow & { readonly rank: number }> = [];
    const finished: Array<OverviewRow & { readonly at: string }> = [];
    const machines: Array<OverviewMachine> = [];
    let loading = false;

    for (const [environmentId, { entry, connection }] of presentations) {
      const { label } = entry.target;
      const threads = get(input.snapshotAtom(environmentId))?.threads ?? [];
      const leadIds = new Set<ThreadId>(
        get(input.leadThreads.enabledAtom(environmentId))
          ? threads.filter(isLeadThread).map(({ id }) => id)
          : [],
      );
      if (connection.phase !== "connected") {
        if (
          connection.error === null &&
          (connection.phase === "connecting" || connection.phase === "available")
        ) {
          loading = true;
          continue;
        }
        machines.push({
          environmentId,
          label,
          status: (resolve) => connectionListStatus(connection, true, resolve),
          leads: threads
            .filter(
              ({ id, archivedAt, deletedAt, settledOverride }) =>
                leadIds.has(id) &&
                archivedAt === null &&
                deletedAt === null &&
                settledOverride !== "settled",
            )
            .map(({ id, title }) => ({ thread: { environmentId, threadId: id }, title }))
            .sort(byTitle),
        });
        continue;
      }

      const machine = presentations.length > 1 ? label : null;
      for (const shell of threads) {
        if (
          shell.archivedAt !== null ||
          shell.deletedAt !== null ||
          isProviderNativeSubagentThread(shell)
        ) {
          continue;
        }
        const { lineage, projectId, title } = shell;
        // What an agent started for itself shows with that agent, unless it is a lead.
        const isShown =
          isListedThreadLineage(lineage) ||
          (lineage.parentThreadId !== null && leadIds.has(lineage.parentThreadId));
        if (!isShown) continue;
        const thread = { environmentId, threadId: shell.id };
        if (asking.has(threadKey(thread))) continue;
        const isLead = leadIds.has(shell.id);
        const base = {
          thread,
          title,
          machine,
          project: isLead ? null : { environmentId, projectId },
          at: null,
          until: null,
        };

        const isSettled = shell.settledOverride === "settled";
        const snoozedUntil = shell.snoozedUntil ? DateTime.formatIso(shell.snoozedUntil) : null;
        if (
          !isSettled &&
          snoozedUntil !== null &&
          until(Date.parse(snoozedUntil)) &&
          effectiveSnoozed(presentThreadShell(environmentId, shell), {
            now: DateTime.formatIso(DateTime.makeUnsafe(now)),
          })
        ) {
          if (isLead) {
            leads.push({
              ...base,
              mark: "waiting",
              reason: null,
              receded: true,
              until: snoozedUntil,
              rank: 2,
            });
          }
          continue;
        }

        const reason = isSettled ? null : leadChildBlock(environmentId, shell);
        if (reason !== null) {
          blocked.push({
            ...base,
            mark: "failed",
            reason,
            receded: false,
            changedAt: DateTime.toEpochMillis(shell.updatedAt),
          });
          continue;
        }

        if (isLead) {
          const { works, ...row } = leadRow(get, thread, shell);
          // A settled lead goes on with what it started.
          if (!isSettled || works) {
            const rank = row.receded ? 1 : 0;
            leads.push({ ...base, ...row, rank });
            continue;
          }
        }

        const merge = leadChildMerge(shell);
        const mergedAt = merge === null ? Number.NaN : Date.parse(merge.at);
        const isMerged = until(mergedAt + DAY_MS);
        const at = isMerged
          ? mergedAt
          : isSettled && shell.settledAt !== null
            ? DateTime.toEpochMillis(shell.settledAt)
            : Number.NaN;
        if (!until(at + DAY_MS)) continue;
        // It went on after the merge.
        if (!isSettled && leadChildPresentation(environmentId, shell).state !== "open") continue;
        finished.push({
          ...base,
          mark: "done",
          reason: isMerged ? merge!.reason : (resolve) => resolve(SETTLED_LABEL),
          receded: false,
          at: DateTime.formatIso(DateTime.makeUnsafe(at)),
        });
      }
    }

    if (Number.isFinite(changesAt)) {
      // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable before its next deadline
      const timer = setTimeout(() => get.refreshSelf(), Math.min(changesAt - now, MAX_TIMER_MS));
      get.addFinalizer(() => clearTimeout(timer));
    }
    return {
      blocked: blocked
        .sort((left, right) => right.changedAt - left.changedAt)
        .map(({ changedAt: _, ...row }) => row),
      leads: leads
        .sort((left, right) => left.rank - right.rank || byTitle(left, right))
        .map(({ rank: _, ...row }) => row),
      finished: finished.sort((left, right) => right.at.localeCompare(left.at)),
      machines,
      loading,
    };
  }).pipe(
    Atom.withEquality<Overview>((left, right) => signature(left) === signature(right)),
    Atom.withLabel("overview"),
  );
}
