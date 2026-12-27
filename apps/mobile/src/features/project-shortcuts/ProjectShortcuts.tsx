import { useAtomValue } from "@effect/atom-react";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { projectShortcuts } from "@t3tools/client-runtime/state/project-shortcuts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { cn } from "../../lib/cn";
import { leadThreads } from "../../state/leadThreads";
import { LeadQuickAddButton, useHasLeads } from "../lead-threads/LeadQuickAddButton";
import { NeedsYouChip } from "../lead-threads/NeedsYouChip";

/**
 * HomeScreen's hook above the thread filters: what needs the user while something does, then a
 * button per pinned project. Tap one again for all. Quick add keeps its place at the end.
 */
export function ProjectShortcuts(props: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedKey: string | null;
  readonly onSelect: (projectKey: string | null) => void;
  readonly gutter: number;
}) {
  const gt = useGT();
  const askingLeads = useAtomValue(leadThreads.askingLeadsAtom);
  const waiting = useAtomValue(leadThreads.needsYouButtonAtom);
  const shortcuts = projectShortcuts({
    groups: props.scopes.filter((scope) => !scope.archived),
    activeKeys: props.selectedKey === null ? [] : [props.selectedKey],
    threads: props.threads,
    askingLeads,
  });
  const hasLeads = useHasLeads();
  if (shortcuts.length === 0 && waiting === null && !hasLeads) return null;
  return (
    <View
      className="flex-row"
      style={{ marginHorizontal: -props.gutter, paddingRight: 20, paddingBottom: 10 }}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingLeft: 20, paddingRight: 8, gap: 8 }}
      >
        {waiting === null ? null : <NeedsYouChip count={waiting} />}
        {shortcuts.map((shortcut) => {
          const project = shortcut.representative;
          return (
            <Pressable
              key={shortcut.key}
              testID="project-shortcut"
              accessibilityRole="button"
              accessibilityState={{ selected: shortcut.active }}
              accessibilityLabel={
                shortcut.needsYou
                  ? gt`Show only ${{ project: shortcut.title }}, needs you`
                  : gt`Show only ${{ project: shortcut.title }}`
              }
              className={cn(
                "size-11 items-center justify-center rounded-2xl border-2 active:opacity-70",
                shortcut.active ? "border-primary bg-subtle" : "border-transparent bg-subtle",
              )}
              onPress={() => props.onSelect(shortcut.active ? null : shortcut.key)}
            >
              <ProjectFavicon
                environmentId={project.environmentId}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                projectTitle={shortcut.title}
                workspaceRoot={project.workspaceRoot}
                fallbackProjects={shortcut.projects}
                size={26}
              />
              {shortcut.needsYou ? (
                <View className="absolute right-0.5 top-0.5 size-2.5 rounded-full bg-warning-foreground" />
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
      {hasLeads ? <LeadQuickAddButton /> : null}
    </View>
  );
}
