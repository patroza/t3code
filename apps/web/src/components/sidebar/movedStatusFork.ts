/** Fork: the thread row's word for the copy that a move to another machine left behind. */
import { movedStatusLabel } from "@t3tools/client-runtime/state/family-move";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { useGT } from "gt-react";

import type { SidebarThreadSummary } from "../../types";

export { ArrowRightIcon as MovedIcon } from "lucide-react";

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
