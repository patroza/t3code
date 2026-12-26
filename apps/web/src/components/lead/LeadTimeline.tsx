import { leadTimelineEntries } from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import type { ReactNode } from "react";

import type { TimelineEntry } from "../../session-logic";
import { useIsLeadThread, useLeadSince, useLeadWorkShown } from "../../state/leadThreads";

function LeadWorking() {
  return (
    <div
      role="status"
      data-testid="lead-working"
      className="chat-content-lane flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground"
    >
      <span aria-hidden className="flex gap-1.5">
        {[0, 1, 2].map((dot) => (
          <span key={dot} className="size-1 rounded-full bg-muted-foreground/60" />
        ))}
      </span>
      <T>Working</T>
    </div>
  );
}

const useHidesLeadWork = (threadRef: ScopedThreadRef | null) => {
  const isLead = useIsLeadThread(threadRef);
  const workShown = useLeadWorkShown(threadRef);
  return isLead && !workShown;
};

/**
 * ThreadTimeline's hook: a lead's timeline without its own work, any other thread's unchanged. One
 * plain line stands in for the running turn, whose usual header times and counts hidden work.
 */
export function useLeadTimeline<
  Props extends { readonly isWorking: boolean; readonly footer?: ReactNode },
>(
  threadRef: ScopedThreadRef | null,
  props: Props,
  entries: ReadonlyArray<TimelineEntry>,
): Props & { readonly timelineEntries: ReadonlyArray<TimelineEntry> } {
  const leadSince = useLeadSince(threadRef);
  if (!useHidesLeadWork(threadRef)) return { ...props, timelineEntries: entries };
  return {
    ...props,
    timelineEntries: leadTimelineEntries(entries, { isWorking: props.isWorking, leadSince }),
    isWorking: false,
    footer: (
      <>
        {props.isWorking ? <LeadWorking /> : null}
        {props.footer}
      </>
    ),
  };
}

/** ChatView's hook around what a thread waits on: a lead's panel and question card say it. */
export function HiddenLeadWork({
  threadRef,
  children,
}: {
  threadRef: ScopedThreadRef | null;
  children: ReactNode;
}) {
  return useHidesLeadWork(threadRef) ? null : children;
}
