import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { leadIsWorking, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react";
import type { ReactNode } from "react";

import { leadThreads, useIsLeadThread } from "../../state/leadThreads";

/** SidebarThreadRow's hook: a lead's last line says what its threads are doing. */
export function LeadThreadStatusLine({
  thread,
  children,
}: {
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "runtime" | "pendingBackgroundTasks"
  >;
  children: ReactNode;
}) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  if (!useIsLeadThread(threadRef)) return children;
  return <StatusLine threadRef={threadRef} working={leadIsWorking(thread)} />;
}

function StatusLine({ threadRef, working }: { threadRef: ScopedThreadRef; working: boolean }) {
  const m = useMessages();
  const counts = useAtomValue(leadThreads.countsAtom(threadRef));
  const { needsYou, label } = leadStatus(counts, working);
  return (
    <div
      data-testid="lead-thread-status"
      className="mt-0.5 flex min-h-4 min-w-0 items-center text-secondary-label text-xs"
    >
      <span className={needsYou ? "truncate text-warning-foreground" : "truncate"}>{m(label)}</span>
    </div>
  );
}
