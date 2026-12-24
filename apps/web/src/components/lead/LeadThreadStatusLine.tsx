import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { leadThreads, useIsLeadThread } from "../../state/leadThreads";

/** SidebarThreadRow's hook: a lead's last line says what its threads are doing. */
export function LeadThreadStatusLine({
  thread,
  children,
}: {
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "runtime">;
  children: ReactNode;
}) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  if (!useIsLeadThread(threadRef)) return children;
  return <StatusLine threadRef={threadRef} working={thread.runtime?.status === "running"} />;
}

function StatusLine({ threadRef, working }: { threadRef: ScopedThreadRef; working: boolean }) {
  const gt = useGT();
  const counts = useAtomValue(leadThreads.countsAtom(threadRef));
  const needsYou = counts["needs-you"];
  const label =
    needsYou === 1
      ? gt`1 thread needs you`
      : needsYou > 1
        ? gt`${{ count: needsYou }} threads need you`
        : counts.working === 1
          ? gt`1 thread working`
          : counts.working > 1
            ? gt`${{ count: counts.working }} threads working`
            : working
              ? gt`Working`
              : gt`No threads working`;
  return (
    <div
      data-testid="lead-thread-status"
      className="mt-0.5 flex min-h-4 min-w-0 items-center text-secondary-label text-xs"
    >
      <span className={needsYou > 0 ? "truncate text-warning-foreground" : "truncate"}>
        {label}
      </span>
    </div>
  );
}
