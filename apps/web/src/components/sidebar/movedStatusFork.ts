/** Fork: the thread row's word for the copy that a move to another machine left behind. */
import { showsAsMoved } from "@t3tools/client-runtime/state/family-move";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { useGT } from "gt-react";

import type { SidebarThreadSummary } from "../../types";

export { ArrowRightIcon as MovedIcon } from "lucide-react";

export const movedStatus = (
  thread: Pick<SidebarThreadSummary, "handoff">,
  status: ThreadListStatus,
  gt: ReturnType<typeof useGT>,
) =>
  showsAsMoved(thread, status)
    ? {
        label: gt({ context: "thread status, the thread goes on on another machine" })`Moved`,
        icon: "moved" as const,
        className: "text-muted-foreground",
      }
    : null;
