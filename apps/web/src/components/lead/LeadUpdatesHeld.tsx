import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";

import { leadThreads } from "../../state/leadThreads";

/** Says why a lead stands still when its held queue shows nothing. The composer has Resume. */
export function LeadUpdatesHeld({ threadRef }: { threadRef: ScopedThreadRef }) {
  if (!useAtomValue(leadThreads.updatesHeldAtom(threadRef))) return null;
  return (
    <p
      role="status"
      data-testid="lead-updates-held"
      className="mb-2 px-3 text-sm text-muted-foreground"
    >
      <T>Updates from threads are on hold</T>
    </p>
  );
}
