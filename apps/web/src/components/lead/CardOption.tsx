import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * One answer on a question card. Not a <button>, because a browser selects no text inside one and
 * its description can hold links.
 */
export function CardOption({
  pressed,
  disabled,
  className,
  onSelect,
  children,
}: {
  pressed: boolean;
  disabled: boolean;
  className: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-pressed={pressed}
      aria-disabled={disabled}
      className={cn(className, "select-text")}
      onClick={(event) => {
        if (disabled) return;
        const option = event.currentTarget;
        const inner = (event.target as Element).closest("a, button, [role='button']");
        if (inner !== option) return;
        // The click that ends a drag over the text selects, it does not answer.
        const selection = option.ownerDocument.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(option, true)) return;
        onSelect();
      }}
      onKeyDown={(event) => {
        if (disabled || event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) onSelect();
      }}
    >
      {children}
    </div>
  );
}
