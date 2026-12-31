/** Fork: the thread row's word for the copy that a move to another machine left behind. */
import { movedStatusLabel } from "@t3tools/client-runtime/state/family-move";

export const movedRowStatus = (...row: Parameters<typeof movedStatusLabel>) => {
  const label = movedStatusLabel(...row);
  return label === null
    ? null
    : {
        label,
        icon: "arrow.right" as const,
        // A long machine name ends in dots and leaves the title its room.
        className: "max-w-40 text-foreground-muted",
        iconTintClassName: "accent-foreground-muted",
      };
};
