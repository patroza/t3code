import {
  createLeadThreadMenu,
  leadMenuEntries,
  type LeadMenuId,
  type LeadThreadActions,
} from "@t3tools/client-runtime/state/lead-threads";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { type M, msg } from "gt-react";

import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { leadThreads } from "../../state/leadThreads";
import { toastManager } from "../ui/toast";

export type { LeadMenuId };

/** The lead entries of the thread menus and the command palette. */
export const buildLeadMenuItems = (
  actions: LeadThreadActions,
  resolve: M,
): ReadonlyArray<ContextMenuItem<LeadMenuId>> =>
  leadMenuEntries(actions, resolve).map(({ id, title, subactions }) => ({
    id,
    label: title,
    icon: "waypoints",
    ...(subactions && {
      children: subactions.map((entry) => ({
        id: entry.id,
        label: entry.title,
        ...(entry.state && { checked: entry.state === "on" }),
      })),
    }),
  }));

/** Whether the command went through. Says why when it did not. */
export function leadCommandSucceeded(
  result: AtomCommandResult<unknown, unknown>,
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

const menu = createLeadThreadMenu<AtomCommandResult<unknown, unknown>>({
  leadThreads,
  registry: appAtomRegistry,
  newId: randomUUID,
  creationSource: "web",
  onResult: (result, m) =>
    void leadCommandSucceeded(result, m(msg("Could not update the lead thread"))),
});

export const leadThreadMenu = {
  items: (ref: ScopedThreadRef, m: M) =>
    buildLeadMenuItems(appAtomRegistry.get(leadThreads.actionsAtom(ref)), m),
  run: menu.run,
};

export type LeadThreadMenu = typeof leadThreadMenu;
