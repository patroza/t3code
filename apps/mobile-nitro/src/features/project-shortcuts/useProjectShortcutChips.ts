import { useAtomValue } from "@effect/atom-react";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { projectShortcuts } from "@t3tools/client-runtime/state/project-shortcuts";
import { useMemo } from "react";

import { leadThreads } from "../../state/leadThreads.ts";
import type { ChipButton } from "../../ui/MenuChips.tsx";
import type { FilterGroup } from "../../ui/NavigationBar.tsx";
import { useLeadQuickAddChip } from "../lead-threads/LeadQuickAdd.tsx";

/** HomeScreen's hook in front of its filter chips: one per pinned project. Tap again for all. */
export function useProjectShortcutChips(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedKey: string;
  readonly onSelect: (patch: { readonly projectKey: string | null }) => void;
  readonly chips: ReadonlyArray<FilterGroup>;
  readonly chipsKey: string;
}): {
  readonly listChips: ReadonlyArray<FilterGroup | ChipButton>;
  readonly listChipsKey: string;
} {
  const { scopes, threads, selectedKey, onSelect, chips, chipsKey } = input;
  const askingLeads = useAtomValue(leadThreads.askingLeadsAtom);
  const quickAdd = useLeadQuickAddChip();
  return useMemo(() => {
    const shortcuts = projectShortcuts({
      groups: scopes,
      activeKeys: [selectedKey],
      threads,
      askingLeads,
    });
    const state = shortcuts.map(({ key, title, active, needsYou }) => [
      key,
      title,
      active,
      needsYou,
    ]);
    return {
      listChips: [
        ...(quickAdd === null ? [] : [quickAdd]),
        ...shortcuts.map((shortcut) => ({
          id: `project-shortcut:${shortcut.key}`,
          label: shortcut.title,
          active: shortcut.active,
          icon: shortcut.needsYou ? "questionmark.circle.fill" : "folder",
          onPress: () => onSelect({ projectKey: shortcut.active ? null : shortcut.key }),
        })),
        ...chips,
      ],
      listChipsKey: `${quickAdd?.label ?? ""}${JSON.stringify(state)}${chipsKey}`,
    };
  }, [scopes, threads, selectedKey, onSelect, chips, chipsKey, askingLeads, quickAdd]);
}
