import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { projectShortcuts } from "@t3tools/client-runtime/state/project-shortcuts";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { leadThreads } from "../../state/leadThreads";
import { LeadQuickAddButton } from "../lead/LeadQuickAdd";
import { NeedsYouButton } from "../lead/NeedsYou";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * Sidebar's hook under its header: what needs the user while something does, a button per pinned
 * project (click again for all), and quick add in its place at the end.
 */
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
  const hasLeads = useAtomValue(leadThreads.quickAdd.leadsAtom, (leads) => leads.length > 0);
  const waiting = useAtomValue(leadThreads.needsYouButtonAtom);
  if (shortcuts.length === 0 && waiting === null && !hasLeads) return null;
  return (
    <div className="mt-1 flex items-start gap-1 px-2">
      <NeedsYouButton />
      <div
        role={shortcuts.length === 0 ? undefined : "group"}
        aria-label={shortcuts.length === 0 ? undefined : gt`Pinned projects`}
        className="flex min-w-0 flex-1 flex-wrap gap-1"
      >
        {shortcuts.map((shortcut) => (
          <SharedTooltipTrigger
            key={shortcut.key}
            label={shortcut.title}
            render={
              <button
                type="button"
                aria-pressed={shortcut.active}
                aria-label={
                  shortcut.needsYou
                    ? gt`Show only ${{ project: shortcut.title }}, needs you`
                    : gt`Show only ${{ project: shortcut.title }}`
                }
                onClick={() => props.onSelect(shortcut.active ? [] : [shortcut.key])}
                className={cn(
                  "relative inline-flex size-8 cursor-pointer items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                  shortcut.active
                    ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border"
                    : "hover:bg-sidebar-row-hover",
                )}
              />
            }
          >
            <ProjectFavicon
              project={shortcut.project}
              monogramTitle={shortcut.title}
              className="size-5 shrink-0"
            />
            {shortcut.needsYou ? (
              <span
                aria-hidden
                className="absolute end-0.5 top-0.5 size-2 rounded-full bg-warning"
              />
            ) : null}
          </SharedTooltipTrigger>
        ))}
      </div>
      <LeadQuickAddButton />
    </div>
  );
}
