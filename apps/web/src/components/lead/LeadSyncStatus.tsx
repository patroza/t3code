import { leadSyncStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { ThreadSyncError, ThreadSyncPhase } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";

import { useLeadRefreshesQuietly } from "../../state/leadThreads";
import { ThreadSyncStatus } from "../chat/ThreadNow";

/** ChatView's hook: `useDelayedStatus` arguments, with a longer silence while a lead refreshes. */
export function useLeadSyncStatus(
  threadRef: ScopedThreadRef | null,
  key: string,
  phase: ThreadSyncPhase | null,
) {
  return leadSyncStatus(useLeadRefreshesQuietly(threadRef) && phase === "syncing", key, phase);
}

/** ChatView's hook around the sync line: a lead's saved messages stay up, so a hint is enough. */
export function LeadSyncStatus({
  threadRef,
  phase,
  loadError = null,
}: {
  threadRef: ScopedThreadRef | null;
  phase: ThreadSyncPhase;
  loadError?: ThreadSyncError | null;
}) {
  const isQuiet = useLeadRefreshesQuietly(threadRef);
  if (!isQuiet || phase !== "syncing")
    return <ThreadSyncStatus phase={phase} loadError={loadError} />;
  return (
    <p role="status" data-testid="lead-updating" className="px-1 text-xs text-muted-foreground">
      <T>Updating…</T>
    </p>
  );
}
