import { useAtomValue } from "@effect/atom-react";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { projectShortcuts } from "@t3tools/client-runtime/state/project-shortcuts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { leadThreads } from "../../state/leadThreads";

/** HomeScreen's hook above the thread filters: a button per pinned project. Tap again for all. */
export function ProjectShortcuts(props: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedKey: string | null;
  readonly onSelect: (projectKey: string | null) => void;
  readonly gutter: number;
}) {
  const gt = useGT();
  const askingLeads = useAtomValue(leadThreads.askingLeadsAtom);
  const shortcuts = projectShortcuts({
    groups: props.scopes.filter((scope) => !scope.archived),
    activeKeys: props.selectedKey === null ? [] : [props.selectedKey],
    threads: props.threads,
    askingLeads,
  });
  if (shortcuts.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -props.gutter, overflow: "visible" }}
      contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 10, gap: 8 }}
    >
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
              "min-h-11 flex-row items-center gap-2 rounded-2xl px-3 active:opacity-70",
              shortcut.active ? "bg-primary" : "bg-subtle",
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
              size={20}
            />
            <Text
              numberOfLines={1}
              className={cn(
                "max-w-32 font-t3-medium text-sm",
                shortcut.active ? "text-primary-foreground" : "text-foreground",
              )}
            >
              {shortcut.title}
            </Text>
            {shortcut.needsYou ? (
              <View className="size-2 rounded-full bg-warning-foreground" />
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
