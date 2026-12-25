import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { leadActivityLabel, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react";
import { CircleDotDashedIcon, CircleHelpIcon } from "lucide-react";
import type { ReactNode } from "react";

import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, type SidebarRowLayout } from "../sidebar/sidebarRowLayout";

type LeadRowThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "runtime" | "pendingBackgroundTasks"
>;

const { top, middle, bottom, hidden } = DEFAULT_SIDEBAR_ROW_LAYOUT;
const TOKENS = [...top, ...middle, ...bottom, ...hidden].filter((token) => token.id !== "spacer");
const isShown = ({ id }: (typeof TOKENS)[number]) => id === "title" || id === "time";

/** The title beside the time, over the line LeadThreadStatusLine fills. */
const LEAD_ROW_LAYOUT: SidebarRowLayout = {
  top: TOKENS.filter(isShown)
    .map((token) => (token.id === "title" ? { ...token, form: "truncate" as const } : token))
    .sort((left) => (left.id === "title" ? -1 : 1)),
  middle: [],
  // A kept line with no items folds, and the card would not reserve its height.
  bottom: [{ id: "spacer", form: null, key: "lead-status" }],
  hidden: TOKENS.filter((token) => !isShown(token)),
  keepLines: ["bottom"],
};

/** SidebarThreadRow's hook: a lead's card has its own layout, whatever rows are set to show. */
export function useLeadRowProps<
  Props extends {
    readonly thread: LeadRowThread;
    readonly variant: string;
    readonly layout: SidebarRowLayout;
  },
>(props: Props): Props {
  const isLead = useIsLeadThread(scopeThreadRef(props.thread.environmentId, props.thread.id));
  return isLead && props.variant === "card" ? { ...props, layout: LEAD_ROW_LAYOUT } : props;
}

/** Draws a lead's card on top of the edges of two more. */
export const leadCardClassName = (layout: SidebarRowLayout) =>
  layout === LEAD_ROW_LAYOUT
    ? {
        item: "pb-2",
        card: "border border-sidebar-border shadow-[0_4px_0_-2px_var(--sidebar),0_4px_0_-1px_var(--sidebar-border),0_7px_0_-4px_var(--sidebar),0_7px_0_-3px_var(--sidebar-border)]",
      }
    : undefined;

/** SidebarThreadRow's hook: a lead's last line says what its threads are doing. */
export function LeadThreadStatusLine({
  thread,
  children,
}: {
  thread: LeadRowThread;
  children: ReactNode;
}) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  if (!useIsLeadThread(threadRef)) return children;
  return <StatusLine threadRef={threadRef} activity={leadActivityLabel(thread)} />;
}

function StatusLine({
  threadRef,
  activity,
}: {
  threadRef: ScopedThreadRef;
  activity: ReturnType<typeof leadActivityLabel>;
}) {
  const m = useMessages();
  const counts = useAtomValue(leadThreads.countsAtom(threadRef));
  const { needsYou, label } = leadStatus(counts, activity);
  return (
    <div
      data-testid="lead-thread-status"
      className="mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 text-secondary-label text-xs"
    >
      {needsYou ? (
        <CircleHelpIcon aria-hidden className="size-3 shrink-0 text-warning" />
      ) : counts.working > 0 ? (
        <CircleDotDashedIcon aria-hidden className="size-3 shrink-0 text-info" />
      ) : null}
      <span className="truncate">{m(label)}</span>
    </div>
  );
}
