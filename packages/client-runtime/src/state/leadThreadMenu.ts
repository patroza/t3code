/** Fork: the lead entries of every thread menu, on web and both mobile apps. */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2CreationSource } from "@t3tools/contracts/orchestrationV2";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

import type { LeadChoice, LeadThreadActions } from "./leadThreads.ts";

export type LeadMenuId =
  | "lead:toggle"
  | "lead:fresh-start"
  | "lead:check-ins"
  | `lead:check-ins:${string}`
  | "lead:put-under"
  | `lead:put-under:${string}`
  | "lead:take-out";

export interface LeadMenuEntry {
  readonly id: LeadMenuId;
  readonly title: string;
  /** The SF Symbol the mobile apps draw. */
  readonly image:
    | "point.3.connected.trianglepath.dotted"
    | "arrow.triangle.2.circlepath"
    | "calendar.badge.clock"
    | "arrow.turn.down.right"
    | "arrow.turn.left.up";
  /** The leads or paces to pick from. Never empty. */
  readonly subactions?: Array<{
    readonly id: LeadMenuId;
    readonly title: string;
    readonly state?: "on" | "off";
  }>;
}

const putUnderId = ({ environmentId, threadId }: ScopedThreadRef) =>
  `lead:put-under:${environmentId}:${threadId}` as const;

export const checkInMenuId = (choice: string) => `lead:check-ins:${choice}` as const;

export function leadMenuEntries(
  { toggle, leads, canTakeOut, startsFresh, savesStartsFresh, checkIns }: LeadThreadActions,
  resolve: M,
): ReadonlyArray<LeadMenuEntry> {
  const entries: LeadMenuEntry[] = [];
  if (toggle !== null) {
    entries.push({
      id: "lead:toggle",
      title:
        toggle === "stop"
          ? resolve(msg("Stop leading: make this a normal thread"))
          : resolve(msg("Make this a lead thread")),
      image: "point.3.connected.trianglepath.dotted",
    });
  }
  if (startsFresh !== null) {
    entries.push({
      id: "lead:fresh-start",
      title: startsFresh
        ? savesStartsFresh
          ? resolve(msg("Stop starting fresh when it gets long (saving…)"))
          : resolve(msg("Stop starting fresh when it gets long"))
        : savesStartsFresh
          ? resolve(msg("Start fresh when it gets long (saving…)"))
          : resolve(msg("Start fresh when it gets long")),
      image: "arrow.triangle.2.circlepath",
    });
  }
  if (checkIns.length > 0) {
    entries.push({
      id: "lead:check-ins",
      title: resolve(msg("Check-ins")),
      image: "calendar.badge.clock",
      subactions: checkIns.map(({ id, label, current }) => ({
        id: checkInMenuId(id),
        title: resolve(label),
        state: current === true ? "on" : "off",
      })),
    });
  }
  if (leads.length > 0) {
    entries.push({
      id: "lead:put-under",
      title: resolve(msg("Put under a lead")),
      image: "arrow.turn.down.right",
      subactions: leads.map((lead) => ({ id: putUnderId(lead.ref), title: lead.title })),
    });
  }
  if (canTakeOut) {
    entries.push({
      id: "lead:take-out",
      title: resolve(msg("Take out of its lead")),
      image: "arrow.turn.left.up",
    });
  }
  return entries;
}

/**
 * Adds the lead entries to a mobile row menu, directly under More. iOS shows three menu levels, so
 * one level deeper, under Organize, the leads to pick from would be lost.
 */
export function withLeadRowEntries<
  Item extends { readonly id?: string | undefined },
  Entry extends Item,
>(
  menu: ReadonlyArray<Item>,
  entries: ReadonlyArray<Entry>,
  submenu: "subactions" | "children",
): Item[] {
  if (entries.length === 0) return [...menu];
  const more = menu.find(({ id }) => id === "more");
  const inMore = (more as { readonly [key in typeof submenu]?: ReadonlyArray<Item> } | undefined)?.[
    submenu
  ];
  if (inMore === undefined) return [...menu, ...entries];
  const organize = inMore.findIndex(({ id }) => id === "organize-menu");
  const at = organize === -1 ? 0 : organize;
  const next = [...inMore.slice(0, at), ...entries, ...inMore.slice(at)];
  return menu.map((item) => (item === more ? { ...item, [submenu]: next } : item));
}

type SetTag<Result> = (
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
  tagged: boolean,
  newId: () => string,
) => Promise<Result>;

/** The lead entries of one app's thread menus, read and run for the thread the menu is about. */
export function createLeadThreadMenu<Result>(input: {
  readonly leadThreads: {
    readonly actionsAtom: (ref: ScopedThreadRef) => Atom.Atom<LeadThreadActions>;
    readonly setLead: SetTag<Result>;
    readonly setStartsFresh: SetTag<Result>;
    readonly putUnderLead: (
      registry: AtomRegistry.AtomRegistry,
      ref: ScopedThreadRef,
      lead: LeadChoice | null,
      newId: () => string,
    ) => Promise<Result> | null;
    readonly setCheckIn: (
      registry: AtomRegistry.AtomRegistry,
      ref: ScopedThreadRef,
      everyMs: number | null,
      creationSource: OrchestrationV2CreationSource,
      newId: () => string,
    ) => Promise<Result | null>;
  };
  readonly creationSource: OrchestrationV2CreationSource;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly newId: () => string;
  readonly onResult: (result: Result, resolve: M) => void;
}) {
  const { leadThreads, registry, newId } = input;
  const read = (ref: ScopedThreadRef) => registry.get(leadThreads.actionsAtom(ref));
  const send = (ref: ScopedThreadRef, id: string) => {
    // Read again: a lead can stop leading while the menu is open.
    const { toggle, leads, startsFresh, checkIns } = read(ref);
    if (id === "lead:toggle")
      return toggle && leadThreads.setLead(registry, ref, toggle === "make", newId);
    if (id === "lead:fresh-start")
      return startsFresh === null
        ? null
        : leadThreads.setStartsFresh(registry, ref, !startsFresh, newId);
    if (id === "lead:take-out") return leadThreads.putUnderLead(registry, ref, null, newId);
    const checkIn = checkIns.find((choice) => checkInMenuId(choice.id) === id);
    if (checkIn)
      return leadThreads.setCheckIn(registry, ref, checkIn.everyMs, input.creationSource, newId);
    const lead = leads.find((candidate) => putUnderId(candidate.ref) === id);
    return lead ? leadThreads.putUnderLead(registry, ref, lead, newId) : null;
  };
  return {
    entries: (ref: ScopedThreadRef, resolve: M) => leadMenuEntries(read(ref), resolve),
    /** Runs a lead entry. False when the choice is not one. */
    run: (ref: ScopedThreadRef, id: string, resolve: M): boolean => {
      if (!id.startsWith("lead:")) return false;
      void (send(ref, id) || null)?.then((result) => {
        if (result !== null) input.onResult(result, resolve);
      });
      return true;
    },
  };
}
