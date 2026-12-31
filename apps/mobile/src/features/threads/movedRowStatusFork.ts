/** Fork: the thread row's word for the copy that a move to another machine left behind. */
import { MOVED_STATUS } from "@t3tools/client-runtime/state/family-move";

export const MOVED_ROW_STATUS = {
  label: MOVED_STATUS,
  icon: "arrow.right",
  className: "text-foreground-muted",
  iconTintClassName: "accent-foreground-muted",
} as const;
