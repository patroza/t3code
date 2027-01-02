/**
 * Fork: threads the user put under a lead, after that lead or the thread itself moved. Only the
 * thread's machine keeps such a placement, so where no machine could tell it of the move, an app
 * that knows both places renews the placement with the user's own command.
 */
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LiveLead } from "@t3tools/contracts/leadPlaceFork";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { formerLedByTagOf, isLeadThread, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";

export interface LeadPlace {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  /** Of a machine that is not connected, the rows are the last this app saw. */
  readonly connected: boolean;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
}

/** A thread that still names an older place of its lead. */
export interface LateThread {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly shell: OrchestrationV2ThreadShell;
  /** The machine this app has to reach first. Null once it can put the thread right itself. */
  readonly waitsFor: string | null;
}

export interface LeadMove {
  readonly thread: ScopedThreadRef;
  readonly lead: ScopedThreadRef;
  readonly title: string;
  /** The tag of the lead it was put under. */
  readonly before: string;
}

export interface LeadFollows {
  /** By the key of the lead they belong to now. */
  readonly late: ReadonlyMap<string, ReadonlyArray<LateThread>>;
  readonly moves: ReadonlyArray<LeadMove>;
}

interface Copy extends ScopedThreadRef {
  readonly place: LeadPlace;
  readonly shell: OrchestrationV2ThreadShell;
}

const NOTHING: LeadFollows = { late: new Map(), moves: [] };
const MAX_STEPS = 16;
const RETRY_MS = 60_000;

const isLive = ({ archivedAt, deletedAt, handoff }: OrchestrationV2ThreadShell) =>
  archivedAt === null && deletedAt === null && handoff?.state !== "departed";
const refOf = ({ environmentId, threadId }: ScopedThreadRef): ScopedThreadRef => ({
  environmentId,
  threadId,
});

/** The leads a thread may go back to. Its server cannot ask other machines, and the app sees them. */
export function liveLeads(
  places: ReadonlyArray<LeadPlace>,
  threadId: ThreadId,
): ReadonlyArray<LiveLead> {
  const fromOf = (ref: ScopedThreadRef) =>
    places
      .find(({ environmentId }) => environmentId === ref.environmentId)
      ?.threads.find(({ id }) => id === ref.threadId)?.movedFrom;
  return places.flatMap(({ connected, environmentId, threads }) =>
    !connected
      ? []
      : threads.flatMap((shell) => {
          if (!isLeadThread(shell) || !isLive(shell) || shell.id === threadId) return [];
          // Two leads under each other would each hide where the other belongs.
          if (ledByTagOf(shell) === ledByTag(threadId)) return [];
          const was: Array<ScopedThreadRef> = [];
          for (
            let from = shell.movedFrom;
            from !== undefined && was.length < MAX_STEPS;
            from = fromOf(from)
          )
            was.push(refOf(from));
          return [{ environmentId, threadId: shell.id, title: shell.title, was }];
        }),
  );
}

export function leadFollows(places: ReadonlyArray<LeadPlace>): LeadFollows {
  const placed: Array<Copy & { readonly tag: string; readonly isFormer: boolean }> = [];
  for (const place of places)
    for (const shell of place.threads) {
      if (!isLive(shell)) continue;
      const current = ledByTagOf(shell);
      const tag = current ?? formerLedByTagOf(shell);
      if (tag === null) continue;
      const { environmentId } = place;
      const isFormer = current === null;
      placed.push({ environmentId, threadId: shell.id, place, shell, tag, isFormer });
    }
  if (placed.length === 0) return NOTHING;

  const copies = new Map<string, Copy>();
  const byTag = new Map<string, Array<Copy>>();
  /** Leads by the tag of the place they say they came from. */
  const arrived = new Map<string, Array<Copy>>();
  const tags = new Set(placed.map(({ tag }) => tag));
  const put = <Row>(rows: Map<string, Array<Row>>, key: string, row: Row) => {
    const same = rows.get(key);
    if (same === undefined) rows.set(key, [row]);
    else same.push(row);
  };
  for (const place of places)
    for (const shell of place.threads) {
      const copy = { environmentId: place.environmentId, threadId: shell.id, place, shell };
      copies.set(threadKey(copy), copy);
      const tag = ledByTag(shell.id);
      if (tags.has(tag)) put(byTag, tag, copy);
      if (shell.movedFrom !== undefined && isLive(shell) && isLeadThread(shell))
        put(arrived, ledByTag(shell.movedFrom.threadId), copy);
    }

  /** Both ends have to say so: the old place where it went, the new one where it came from. */
  const latest = (lead: Copy): Copy | null => {
    let at = lead;
    for (let step = 0; step < MAX_STEPS; step++) {
      const { handoff } = at.shell;
      if (handoff?.state !== "departed") return at;
      const next = copies.get(threadKey(handoff));
      const from = next?.shell.movedFrom;
      if (next === undefined || from === undefined || threadKey(from) !== threadKey(at))
        return null;
      at = next;
    }
    return null;
  };

  const late = new Map<string, Array<LateThread>>();
  const moves: Array<LeadMove> = [];
  const show = ({ environmentId, place, shell }: Copy, lead: Copy, waitsFor: string | null) =>
    put(late, threadKey(lead), { environmentId, machine: place.machine, shell, waitsFor });
  for (const thread of placed) {
    const { shell, tag, isFormer, place } = thread;
    const from = shell.delegatedFrom ?? undefined;
    const candidates = byTag.get(tag) ?? [];
    const at = (from ?? thread).environmentId;
    // The tag of a lead under a lead names no machine, and any machine can have a thread of that
    // name. The thread's own machine goes first, and otherwise there has to be just one.
    const named =
      candidates.find(({ environmentId }) => environmentId === at) ??
      (from === undefined && candidates.length === 1 ? candidates[0] : undefined);
    if (named === undefined && from === undefined && candidates.length > 1) continue;
    if (named === undefined) {
      // This app does not know the old place. That the lead says it came from there is enough to
      // show the thread, but not to change it.
      for (const lead of arrived.get(tag) ?? []) {
        const before = lead.shell.movedFrom!.environmentId;
        if (from === undefined || from.environmentId === before)
          show(thread, lead, lead.shell.linkOrigin?.label ?? before);
      }
      continue;
    }
    const lead = latest(named);
    if (lead === null || (lead === named && !isFormer)) continue;
    if (!isLive(lead.shell) || !isLeadThread(lead.shell)) continue;
    const { movedFrom } = shell;
    const old = movedFrom === undefined ? undefined : copies.get(threadKey(movedFrom));
    // Its machine could not confirm its lead, so the place it came from has to.
    if (isFormer && (old === undefined || formerLedByTagOf(old.shell) !== tag)) {
      show(thread, lead, shell.linkOrigin?.label ?? place.machine);
      continue;
    }
    if (from === undefined && named.environmentId !== at && !named.place.connected) {
      show(thread, lead, named.place.machine);
      continue;
    }
    show(thread, lead, place.connected ? null : place.machine);
    // What it works on belongs to the place it began for, as on any machine that is linked.
    if (!place.connected || WORKING.has(shell.status)) continue;
    moves.push({
      thread: refOf(thread),
      lead: refOf(lead),
      title: lead.shell.title,
      before: tag,
    });
  }
  return { late, moves };
}

const WORKING: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** Puts threads right as long as the app runs. Returns how to stop. */
export function startLeadFollow(
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly movesAtom: Atom.Atom<ReadonlyArray<LeadMove>>;
    readonly mayChange: (environmentId: EnvironmentId) => boolean;
    /** Whether the machine took it. */
    readonly dispatch: (
      environmentId: EnvironmentId,
      command: Extract<OrchestrationV2Command, { readonly type: "thread.tag.set" }>,
    ) => Promise<boolean>;
  },
): () => void {
  const tried = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const run = (moves: ReadonlyArray<LeadMove>) => {
    for (const { thread, lead, title, before } of moves) {
      // The same in every app, so that several of them make one change.
      const commandId = CommandId.make(`fork:follow-lead:${thread.threadId}:${lead.threadId}`);
      if (tried.has(commandId) || !input.mayChange(thread.environmentId)) continue;
      tried.add(commandId);
      void input
        .dispatch(thread.environmentId, {
          type: "thread.tag.set",
          commandId,
          threadId: thread.threadId,
          tag: ledByTag(lead.threadId),
          tagged: true,
          leadParent: { ...lead, title },
          leadBefore: before,
        })
        .then((done) => {
          if (done) return;
          // oxlint-disable-next-line effecttsgo/global-timers -- plain app code outside an Effect
          const timer = setTimeout(() => {
            timers.delete(timer);
            tried.delete(commandId);
            run(registry.get(input.movesAtom));
          }, RETRY_MS);
          timers.add(timer);
        });
    }
  };
  const stop = registry.subscribe(input.movesAtom, run, { immediate: true });
  return () => {
    stop();
    for (const timer of timers) clearTimeout(timer);
  };
}
