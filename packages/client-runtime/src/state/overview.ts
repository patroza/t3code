/** Fork: what is going on across all leads and machines, below what needs the user. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import { connectionListStatus, type EnvironmentPresentation } from "../connection/presentation.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { LeadProjectIndex } from "./leadRow.ts";
import {
  LEAD_CHILD_GROUPS,
  leadActivityLabel,
  type LeadChildMark,
  leadChildBlock,
  leadChildMerge,
  leadChildPresentation,
  type LeadChildReason,
  type LeadChildState,
  type LeadRowChild,
  leadStatus,
  openPullRequests,
} from "./leadThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { shortProjectTitles } from "./projectShortcuts.ts";
import { type createThreadFamilyAtoms, threadFamilyRead } from "./threadFamilies.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { isShownUnderParent, movedThreadCopyKeys } from "./threadShell.ts";

/** A thread, or a machine that cannot be reached, which has none to open. */
export interface OverviewRow extends LeadRowChild {
  readonly id: string;
  /** Null for a lead, whose row shows the pictures of its projects. */
  readonly project: ScopedProjectRef | null;
  /** When it finished. */
  readonly at: string | null;
  /** Until when the user put it away. */
  readonly until: string | null;
}

export interface Overview {
  /** Only those with something in them. */
  readonly groups: ReadonlyArray<{
    readonly label: Msg | string;
    readonly count: number;
    readonly rows: ReadonlyArray<OverviewRow>;
  }>;
  /** A machine connects for the first time, so more can follow. */
  readonly connecting: boolean;
  /** The threads of a lead are still being read. */
  readonly loading: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** A longer group shows this many rows until the user asks for the rest. */
export const OVERVIEW_GROUP_SIZE = 10;

/** By group. Kept, so coming back from a thread finds the group as it was left. */
export const overviewShowsAllAtom = Atom.family((_label: Msg | string) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

const groupLabel = (state: LeadChildState) =>
  LEAD_CHILD_GROUPS.find((group) => group.state === state)!.label;
const READY_LABEL = groupLabel("ready");
const WORKING_LABEL = groupLabel("working");
const SETTLED_LABEL = groupLabel("settled");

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

const signature = (overview: Overview) =>
  JSON.stringify(overview, (_key, value: unknown) =>
    typeof value === "function" ? (value as LeadChildReason)(mSource) : value,
  );

export function createOverviewAtoms(input: {
  readonly presentationsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "entry" | "connection">>
  >;
  readonly threadShells: {
    readonly visibleThreadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
    readonly delegatedUnderParentAtom: Atom.Atom<ReadonlySet<string>>;
  };
  readonly threadFamilies: Pick<
    ReturnType<typeof createThreadFamilyAtoms>,
    "familyAtom" | "mountAtom"
  >;
  readonly leadThreads: {
    readonly leadIdsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
    readonly countsAtom: (ref: ScopedThreadRef) => Atom.Atom<Record<LeadChildState, number>>;
    readonly askingThreadsAtom: Atom.Atom<ReadonlySet<string>>;
  };
}) {
  const { leadIdsAtom, countsAtom, askingThreadsAtom } = input.leadThreads;

  /** Every thread once: where a moved one was before is left out, as in the thread list. */
  const threadsAtom = Atom.make((get) => {
    // Read here and not above: a caller's atoms may not exist yet while modules load.
    const threads = get(input.threadShells.visibleThreadShellsAtom).filter(
      ({ archivedAt }) => archivedAt === null,
    );
    const copies = movedThreadCopyKeys(threads);
    return copies.size === 0
      ? threads
      : threads.filter(
          ({ environmentId, id }) => !copies.has(threadKey({ environmentId, threadId: id })),
        );
  });

  /**
   * Whether a thread under a settled lead can be blocked or just finished, from the lead's own row:
   * reading the threads of every old one to find out would cost a request each.
   */
  const mayHaveNews = (
    get: Atom.AtomContext,
    { environmentId, source }: EnvironmentThreadShell,
  ) => {
    const { id: threadId, settledAt, latestRunRequestedAt, latestRunCompletedAt } = source;
    const since = settledAt === null ? 0 : DateTime.toEpochMillis(settledAt);
    return (
      // oxlint-disable-next-line effecttsgo/global-date -- compared with times shown to the viewer
      since + DAY_MS > Date.now() ||
      // A thread that ends its turn reports to its lead, which then takes one too.
      [latestRunRequestedAt, latestRunCompletedAt].some(
        (at) => at != null && DateTime.toEpochMillis(at) > since,
      ) ||
      openPullRequests(source).length > 0 ||
      get(countsAtom({ environmentId, threadId })).working > 0
    );
  };

  /** The leads whose threads are read. */
  const readLeadsAtom = Atom.make((get) => {
    const presentations = get(input.presentationsAtom);
    return get(threadsAtom)
      .filter(
        (row) =>
          presentations.get(row.environmentId)?.connection.phase === "connected" &&
          get(leadIdsAtom(row.environmentId)).has(row.id) &&
          (row.source.settledOverride !== "settled" || mayHaveNews(get, row)),
      )
      .map(({ environmentId, id }) => threadKey({ environmentId, threadId: id }));
  }).pipe(Atom.withEquality(arrayElementsEqual<string>));

  /**
   * While mounted, brings in the threads under those leads: a server leaves the idle ones out
   * of what it sends by itself. Subscribed, because bringing them in changes what it reads.
   */
  const leadFamiliesAtom = Atom.make((get) => {
    const held = new Map<string, () => void>();
    get.addFinalizer(() => held.forEach((release) => release()));
    get.subscribe(
      readLeadsAtom,
      (leads) => {
        for (const [key, release] of held) {
          if (leads.includes(key)) continue;
          held.delete(key);
          release();
        }
        for (const key of leads) {
          if (held.has(key)) continue;
          const { environmentId, threadId } = parseThreadKey(key);
          const family = input.threadFamilies.mountAtom(environmentId, threadId, "overview");
          held.set(key, get.registry.mount(family));
        }
      },
      { immediate: true },
    );
  });

  /** From thread rows alone, like the lead's row in the thread list. */
  const leadRow = (get: Atom.AtomContext, thread: ScopedThreadRef, row: EnvironmentThreadShell) => {
    const own = leadChildPresentation(thread.environmentId, row.source);
    const counts = get(countsAtom(thread));
    const activity = own.mark === "working" ? WORKING_LABEL : leadActivityLabel(row);
    const { needsYou, label } = leadStatus(counts, activity, row);
    const works = counts.working > 0 || own.state === "working";
    const ready = counts.ready > 0 || own.state === "ready";
    const read = get(readLeadsAtom).includes(threadKey(thread))
      ? threadFamilyRead(get(input.threadFamilies.familyAtom(thread.environmentId, row.id)))
      : "settled";
    // Nothing can be said to be idle before its threads are known.
    const says =
      read !== "settled" && label === leadActivityLabel(null)
        ? read === "pending"
          ? msg("Loading…")
          : msg("Couldn't load its threads")
        : label;
    const mark: LeadChildMark = needsYou
      ? "needs-you"
      : works
        ? counts.working > 0
          ? "working"
          : own.mark
        : ready
          ? "ready"
          : "done";
    return {
      mark,
      works,
      loads: read === "pending",
      says: [...(needsYou || works || !ready ? [says] : []), ...(ready ? [READY_LABEL] : [])],
      receded: !needsYou && !ready && !works,
    };
  };

  const overviewAtom = Atom.make((get): Overview => {
    // oxlint-disable-next-line effecttsgo/global-date -- compared with times shown to the viewer
    const now = Date.now();
    let changesAt = Number.POSITIVE_INFINITY;
    const until = (at: number) => {
      if (at > now) changesAt = Math.min(changesAt, at);
      return at > now;
    };
    const asking = get(askingThreadsAtom);
    const underParent = get(input.threadShells.delegatedUnderParentAtom);
    const presentations = [...get(input.presentationsAtom)].filter(
      ([, { entry }]) => entry.enabled,
    );
    const byMachine = new Map<EnvironmentId, Array<EnvironmentThreadShell>>(
      presentations.map(([environmentId]) => [environmentId, []]),
    );
    for (const thread of get(threadsAtom)) byMachine.get(thread.environmentId)?.push(thread);
    // Where most threads are goes without saying.
    const most = Math.max(...[...byMachine.values()].map(({ length }) => length));
    const usual = presentations.find(([id]) => byMachine.get(id)!.length === most)?.[0];

    const blocked: Array<OverviewRow & { readonly changedAt: string }> = [];
    const leads: Array<OverviewRow & { readonly rank: number }> = [];
    const finished: Array<OverviewRow & { readonly at: string }> = [];
    const machines: Array<OverviewRow> = [];
    let unreachable = 0;
    let connecting = false;
    let loading = false;

    for (const [environmentId, { entry, connection }] of presentations) {
      const { label } = entry.target;
      const threads = byMachine.get(environmentId)!;
      const leadIds = get(leadIdsAtom(environmentId));
      const blank = {
        mark: null,
        reason: null,
        receded: false,
        machine: null,
        project: null,
        at: null,
        until: null,
      };
      if (connection.phase !== "connected") {
        if (
          connection.error === null &&
          (connection.phase === "connecting" || connection.phase === "available")
        ) {
          connecting = true;
          continue;
        }
        unreachable += 1;
        machines.push(
          {
            ...blank,
            id: environmentId,
            thread: null,
            title: label,
            reason: (resolve) => connectionListStatus(connection, true, resolve),
          },
          // Known from before, so without what they do.
          ...threads
            .filter(({ id, source }) => leadIds.has(id) && source.settledOverride !== "settled")
            .map(({ id, title }) => {
              const thread = { environmentId, threadId: id };
              return { ...blank, id: threadKey(thread), thread, title, receded: true };
            })
            .sort(byTitle),
        );
        continue;
      }

      for (const row of threads) {
        const { source: shell, delegatedFrom } = row;
        const { lineage, projectId, title } = shell;
        const thread = { environmentId, threadId: shell.id };
        const id = threadKey(thread);
        if (asking.has(id) || isProviderNativeSubagentThread(shell)) continue;
        // What an agent started for itself shows with that agent, unless it is a lead.
        const isLeads =
          (lineage.relationshipToParent === "subagent" &&
            lineage.parentThreadId !== null &&
            leadIds.has(lineage.parentThreadId)) ||
          (delegatedFrom != null &&
            get(leadIdsAtom(delegatedFrom.environmentId)).has(delegatedFrom.threadId));
        if (isShownUnderParent(thread, lineage, underParent) && !isLeads) continue;
        const isLead = leadIds.has(shell.id);
        const base = {
          ...blank,
          id,
          thread,
          title,
          machine: environmentId === usual ? null : label,
          project: isLead ? null : { environmentId, projectId },
        };

        const isSettled = shell.settledOverride === "settled";
        const { snoozedUntil } = row;
        if (
          !isSettled &&
          snoozedUntil != null &&
          until(Date.parse(snoozedUntil)) &&
          effectiveSnoozed(row, { now: DateTime.formatIso(DateTime.makeUnsafe(now)) })
        ) {
          if (isLead) {
            leads.push({ ...base, mark: "waiting", receded: true, until: snoozedUntil, rank: 2 });
          }
          continue;
        }

        const lead = isLead ? leadRow(get, thread, row) : null;
        if (lead?.loads) loading = true;
        const block = isSettled ? null : leadChildBlock(environmentId, shell);
        if (block !== null) {
          const says = lead?.works ? lead.says : [];
          blocked.push({
            ...base,
            mark: "failed",
            reason: (resolve) => [block(resolve), ...says.map((text) => resolve(text))].join(" · "),
            changedAt: row.updatedAt,
          });
          continue;
        }

        // A settled lead goes on with what it started.
        if (lead !== null && (!isSettled || lead.works)) {
          const { mark, receded, says } = lead;
          const reason: LeadChildReason = (resolve) =>
            says.map((text) => resolve(text)).join(" · ");
          leads.push({ ...base, mark, receded, reason, rank: receded ? 1 : 0 });
          continue;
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
        const isFailed = !isMerged && shell.status === "failed";
        const says = isFailed ? msg({ context: "thread status" })`Failed` : SETTLED_LABEL;
        finished.push({
          ...base,
          mark: isFailed ? "failed" : "done",
          reason: isMerged ? merge!.reason : (resolve) => resolve(says),
          at: DateTime.formatIso(DateTime.makeUnsafe(at)),
        });
      }
    }

    if (Number.isFinite(changesAt)) {
      // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable before its next deadline
      const timer = setTimeout(() => get.refreshSelf(), Math.min(changesAt - now, MAX_TIMER_MS));
      get.addFinalizer(() => clearTimeout(timer));
    }
    blocked.sort((left, right) => right.changedAt.localeCompare(left.changedAt));
    leads.sort((left, right) => left.rank - right.rank || byTitle(left, right));
    finished.sort((left, right) => right.at.localeCompare(left.at));
    return {
      groups: [
        {
          label: msg({ context: "threads that cannot go on" })`Blocked`,
          rows: blocked,
          count: blocked.length,
        },
        { label: msg("Leads"), rows: leads, count: leads.length },
        { label: msg("Finished in the last 24 hours"), rows: finished, count: finished.length },
        { label: msg("Machines that can't be reached"), rows: machines, count: unreachable },
      ].filter(({ count }) => count > 0),
      connecting,
      loading,
    };
  }).pipe(
    Atom.withEquality<Overview>((left, right) => signature(left) === signature(right)),
    Atom.withLabel("overview"),
  );

  return { overviewAtom, leadFamiliesAtom };
}
