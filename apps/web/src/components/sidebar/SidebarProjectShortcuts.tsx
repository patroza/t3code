import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { projectShortcuts } from "@t3tools/client-runtime/state/project-shortcuts";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { leadThreads } from "../../state/leadThreads";
import { ProjectFavicon } from "../ProjectFavicon";

/** Sidebar's hook under its header: a button per pinned project. Click again for all. */
export function SidebarProjectShortcuts(props: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  selectedKeys: ReadonlyArray<string>;
  onSelect: (keys: readonly string[]) => void;
}) {
  const gt = useGT();
  const askingLeads = useAtomValue(leadThreads.askingLeadsAtom);
  const shortcuts = projectShortcuts({
    groups: props.groups.map((group) => ({
      key: group.projectKey,
      title: group.displayName,
      projects: group.memberProjects,
      projectRefs: group.memberProjectRefs,
      project: group,
    })),
    activeKeys: props.selectedKeys,
    threads: props.threads,
    askingLeads,
  });
  if (shortcuts.length === 0) return null;
  return (
    <div role="group" aria-label={gt`Pinned projects`} className="mt-1 flex flex-wrap gap-1 px-2">
      {shortcuts.map((shortcut) => (
        <button
          key={shortcut.key}
          type="button"
          aria-pressed={shortcut.active}
          aria-label={
            shortcut.needsYou
              ? gt`Show only ${{ project: shortcut.title }}, needs you`
              : gt`Show only ${{ project: shortcut.title }}`
          }
          onClick={() => props.onSelect(shortcut.active ? [] : [shortcut.key])}
          className={cn(
            "inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            shortcut.active
              ? "bg-sidebar-row-active text-sidebar-foreground"
              : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          )}
        >
          <ProjectFavicon project={shortcut.project} className="size-4 shrink-0" />
          <span className="truncate" dir="auto">
            {shortcut.title}
          </span>
          {shortcut.needsYou ? (
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          ) : null}
        </button>
      ))}
    </div>
  );
}
