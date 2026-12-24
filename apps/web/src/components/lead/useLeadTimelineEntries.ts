import { leadTimelineEntries } from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { TimelineEntry } from "../../session-logic";
import { useIsLeadThread, useLeadWorkShown } from "../../state/leadThreads";

/** ThreadTimeline's hook: a lead's timeline without its own work, any other thread's unchanged. */
export function useLeadTimelineEntries(
  threadRef: ScopedThreadRef | null,
  entries: ReadonlyArray<TimelineEntry>,
  isWorking: boolean,
): ReadonlyArray<TimelineEntry> {
  const isLead = useIsLeadThread(threadRef);
  const workShown = useLeadWorkShown(threadRef);
  return isLead && !workShown ? leadTimelineEntries(entries, isWorking) : entries;
}
