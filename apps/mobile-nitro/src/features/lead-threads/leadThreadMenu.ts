import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  createLeadThreadMenu,
  withLeadRowEntries,
} from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import type { MenuEntry } from "../../ui/ContextMenu.tsx";
import { showAlert } from "../../ui/uikit.ts";

/** Whether the command went through. Says why when it did not. */
export function leadCommandSucceeded(
  result: Awaited<ReturnType<typeof leadThreads.setLead>>,
  m: MessageResolver,
): boolean {
  if (result._tag !== "Failure") return true;
  if (!isAtomCommandInterrupted(result)) {
    void showAlert(
      m(msg("Could not update the lead thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  }
  return false;
}

export const leadThreadMenu = createLeadThreadMenu({
  leadThreads,
  registry: appAtomRegistry,
  newId: randomUUID,
  onResult: (result: Parameters<typeof leadCommandSucceeded>[0], m) =>
    void leadCommandSucceeded(result, m),
});

const refOf = (thread: EnvironmentThreadShell) => ({
  environmentId: thread.environmentId,
  threadId: thread.id,
});

/** ThreadListRow's hook: its long-press menu plus the lead entries of the pressed thread. */
export const withLeadRowMenu = (
  menu: ReadonlyArray<MenuEntry>,
  thread: EnvironmentThreadShell,
  m: MessageResolver,
): MenuEntry[] =>
  withLeadRowEntries<MenuEntry, MenuEntry>(
    menu,
    leadThreadMenu.entries(refOf(thread), m).map(({ id, title, image, subactions }) => ({
      id,
      title,
      systemImage: image,
      ...(subactions && { children: subactions }),
    })),
    "children",
  );

/** ThreadListRow's other hook: runs a lead entry. False when the choice is not one. */
export const runLeadRowMenu = (thread: EnvironmentThreadShell, id: string, m: MessageResolver) =>
  leadThreadMenu.run(refOf(thread), id, m);
