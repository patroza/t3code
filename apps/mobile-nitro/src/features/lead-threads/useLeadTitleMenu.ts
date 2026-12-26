import { useAtomValue } from "@effect/atom-react";
import { leadMenuEntries } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { chooseOption } from "../../ui/uikit.ts";
import { leadThreadMenu } from "./leadThreadMenu.ts";
import { useLeadCatchUp } from "./useLeadCatchUp.ts";

interface TitleMenu {
  readonly items: ReadonlyArray<NavigationFilter>;
  readonly onSelect: (id: string) => void | Promise<void>;
}

const CATCH_UP = "lead-catch-me-up";

/**
 * ThreadScreen's hook: the menu behind the thread's title, with "Catch me up" before the thread's
 * own actions and the lead settings after them. Unchanged while the server has lead threads off.
 */
export function useLeadTitleMenu(
  threadRef: ScopedThreadRef,
  shell: EnvironmentThreadShell | null,
  menu: TitleMenu | undefined,
): TitleMenu | undefined {
  const m = useMessages();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const enabled = useAtomValue(leadThreads.enabledAtom(threadRef.environmentId));
  const isLead = useAtomValue(leadThreads.isLeadAtom(threadRef));
  const { catchUp } = useLeadCatchUp();
  const actions = useAtomValue(leadThreads.actionsAtom(threadRef));
  // A child answers to its lead, so only a listed thread can become one.
  if (
    !enabled ||
    !canOperate ||
    shell === null ||
    shell.lineage.relationshipToParent === "subagent"
  ) {
    return menu;
  }
  const entries = leadMenuEntries(actions, m);
  if (!isLead && entries.length === 0) return menu;
  const item = (id: string, title: string) => ({ id, title, group: "lead", on: false });
  return {
    items: [
      ...(isLead ? [item(CATCH_UP, m(msg("Catch me up")))] : []),
      ...(menu?.items ?? []),
      ...entries.map(({ id, title }) => item(id, title)),
    ],
    onSelect: async (id) => {
      if (id === CATCH_UP) return void catchUp(threadRef);
      const entry = entries.find((candidate) => candidate.id === id);
      if (entry === undefined) return menu?.onSelect(id);
      if (entry.subactions === undefined) return void leadThreadMenu.run(threadRef, id, m);
      // The native title menu is flat, so an entry with choices asks in a second step, like Snooze.
      const index = await chooseOption(
        entry.title,
        entry.subactions.map(({ title, state }) => ({ title, selected: state === "on" })),
      );
      const choice = entry.subactions[index];
      if (choice) leadThreadMenu.run(threadRef, choice.id, m);
    },
  };
}
