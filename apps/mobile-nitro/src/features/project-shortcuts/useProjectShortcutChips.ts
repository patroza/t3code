import { useAtomValue } from "@effect/atom-react";
import { overviewLabel } from "@t3tools/client-runtime/state/lead-threads";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { projectShortcuts } from "@t3tools/client-runtime/state/project-shortcuts";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import type { ChipButton } from "../../ui/MenuChips.tsx";
import type { FilterGroup } from "../../ui/NavigationBar.tsx";
import { useLeadQuickAddChip } from "../lead-threads/LeadQuickAdd.tsx";

/**
 * HomeScreen's hook in front of its filter chips: the way to the overview, quick add, then one per
 * pinned project. Tap one again for all.
 */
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
  /** Without the filters, which Android has in its header. */
  readonly shortcutChips: ReadonlyArray<ChipButton>;
} {
  const { scopes, threads, selectedKey, onSelect, chips, chipsKey } = input;
  const askingLeads = useAtomValue(leadThreads.askingLeadsAtom);
  const waiting = useAtomValue(leadThreads.needsYouButtonAtom);
  const onlySnoozed = useAtomValue(leadThreads.onlySnoozedCountAtom);
  const m = useMessages();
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
    const overview = overviewLabel(waiting, onlySnoozed, m);
    const shortcutChips: ReadonlyArray<ChipButton> = [
      {
        id: "needs-you",
        label: overview,
        icon:
          waiting === null
            ? "list.bullet.indent"
            : waiting === 0
              ? "clock"
              : "questionmark.circle.fill",
        onPress: () => openTabDetail("Chats", "NeedsYou"),
      },
      ...(quickAdd === null ? [] : [quickAdd]),
      ...shortcuts.map((shortcut) => ({
        id: `project-shortcut:${shortcut.key}`,
        label: shortcut.title,
        active: shortcut.active,
        icon: shortcut.needsYou ? "questionmark.circle.fill" : "folder",
        onPress: () => onSelect({ projectKey: shortcut.active ? null : shortcut.key }),
      })),
    ];
    return {
      shortcutChips,
      listChips: [...shortcutChips, ...chips],
      listChipsKey: `${JSON.stringify([overview, quickAdd?.label, state])}${chipsKey}`,
    };
  }, [
    scopes,
    threads,
    selectedKey,
    onSelect,
    chips,
    chipsKey,
    askingLeads,
    waiting,
    onlySnoozed,
    m,
    quickAdd,
  ]);
}
