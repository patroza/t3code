/** Fork: the thread row's word for the copy that a move to another machine left behind. */
import { movedStatusLabel, namesMachine } from "@t3tools/client-runtime/state/family-move";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { SidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import { useGT } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import { textDirection } from "../../textDirection";
import { cn } from "../../lib/utils";
import type { SidebarThreadSummary } from "../../types";

export { isMachineName } from "@t3tools/client-runtime/state/family-move";
export { ArrowRightIcon as MovedIcon };

export const movedStatus = (
  thread: Pick<SidebarThreadSummary, "handoff">,
  status: ThreadListStatus,
  gt: ReturnType<typeof useGT>,
) =>
  thread.handoff && movedStatusLabel(thread, status) !== null
    ? {
        label: gt({
          context: "thread status, the thread goes on on another machine, keep it short",
        })`Moved to ${{ machine: thread.handoff.label }}`,
        icon: "moved" as const,
        // A long machine name ends in dots and leaves the title its room.
        className:
          "inline-block max-w-36 truncate align-bottom text-muted-foreground [&_svg]:me-1 [&_svg]:inline",
      }
    : null;

/** The status for the line that names the machine. Null when it is another one, or has no such line. */
export const movedLine = (
  status: { readonly icon: string; readonly label: string } | null | undefined,
  layout?: SidebarRowLayout,
): string | null =>
  status?.icon === "moved" && (layout === undefined || namesMachine(layout)) ? status.label : null;

export function MovedLine({ label, wraps = false }: { label: string; wraps?: boolean }) {
  return (
    <span
      data-testid="moved-line"
      className={cn(
        "flex min-w-0 items-center",
        wraps ? "gap-2" : "max-w-max gap-1.5 grow-[100] basis-0 text-secondary-label text-xs",
      )}
    >
      <ArrowRightIcon
        aria-hidden
        className={cn(
          "shrink-0",
          wraps ? "size-3 text-muted-foreground" : "size-3.5 text-icon-muted",
        )}
      />
      <span
        className={wraps ? "min-w-0 wrap-anywhere text-foreground/75" : "min-w-0 truncate"}
        dir={textDirection(label)}
      >
        {label}
      </span>
    </span>
  );
}

/** The hover card's line, which has room for a name of any length. */
export function MovedTooltipLine({ thread }: { thread: Pick<SidebarThreadSummary, "handoff"> }) {
  const status = movedStatus(thread, "ready", useGT());
  return status && <MovedLine label={status.label} wraps />;
}
