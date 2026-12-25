import type { LeadThreadActions } from "@t3tools/client-runtime/state/lead-threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { type M, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { leadThreads } from "../../state/leadThreads";
import { toastManager } from "../ui/toast";

export type LeadMenuId =
  | "lead:toggle"
  | "lead:fresh-start"
  | "lead:put-under"
  | `lead:put-under:${string}`
  | "lead:take-out";

const putUnderId = ({ environmentId, threadId }: ScopedThreadRef) =>
  `lead:put-under:${environmentId}:${threadId}` as const;

/** The lead entries of the thread menus and the command palette. */
export function buildLeadMenuItems(
  { toggle, leads, canTakeOut, startsFresh }: LeadThreadActions,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<LeadMenuId>> {
  return [
    ...(toggle === null
      ? []
      : [
          {
            id: "lead:toggle" as const,
            label:
              toggle === "stop"
                ? resolve(msg("Stop leading: make this a normal thread"))
                : resolve(msg("Make this a lead thread")),
            icon: "waypoints",
          },
        ]),
    ...(startsFresh === null
      ? []
      : [
          {
            id: "lead:fresh-start" as const,
            label: startsFresh
              ? resolve(msg("Stop starting fresh when it gets long"))
              : resolve(msg("Start fresh when it gets long")),
            icon: "waypoints",
          },
        ]),
    ...(leads.length === 0
      ? []
      : [
          {
            id: "lead:put-under" as const,
            label: resolve(msg("Put under a lead")),
            icon: "waypoints",
            children: leads.map((lead) => ({ id: putUnderId(lead.ref), label: lead.title })),
          },
        ]),
    ...(canTakeOut
      ? [
          {
            id: "lead:take-out" as const,
            label: resolve(msg("Take out of its lead")),
            icon: "waypoints",
          },
        ]
      : []),
  ];
}

/** Whether the command went through. Says why when it did not. */
export function leadCommandSucceeded(
  result: Awaited<ReturnType<typeof leadThreads.setLead>>,
  title: string,
): boolean {
  if (result._tag !== "Failure") return true;
  if (!isAtomCommandInterrupted(result)) {
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      description: failure instanceof Error ? failure.message : undefined,
    });
  }
  return false;
}

const readActions = (ref: ScopedThreadRef) => appAtomRegistry.get(leadThreads.actionsAtom(ref));

export const leadThreadMenu = {
  items: (ref: ScopedThreadRef, m: M) => buildLeadMenuItems(readActions(ref), m),
  /** Runs a lead entry. False when the choice is not one. */
  run: (ref: ScopedThreadRef, id: string, m: M): boolean => {
    if (!id.startsWith("lead:")) return false;
    const { toggle, leads, startsFresh } = readActions(ref);
    // Read again: a lead can stop leading while the menu is open.
    const lead = leads.find((candidate) => putUnderId(candidate.ref) === id);
    const sent =
      id === "lead:toggle"
        ? toggle && leadThreads.setLead(appAtomRegistry, ref, toggle === "make", randomUUID)
        : id === "lead:fresh-start"
          ? startsFresh !== null &&
            leadThreads.setStartsFresh(appAtomRegistry, ref, !startsFresh, randomUUID)
          : id === "lead:take-out"
            ? leadThreads.putUnderLead(appAtomRegistry, ref, null, randomUUID)
            : lead && leadThreads.putUnderLead(appAtomRegistry, ref, lead, randomUUID);
    if (!sent) return true;
    void sent.then((result) =>
      leadCommandSucceeded(result, m(msg("Could not update the lead thread"))),
    );
    return true;
  },
};

export type LeadThreadMenu = typeof leadThreadMenu;
