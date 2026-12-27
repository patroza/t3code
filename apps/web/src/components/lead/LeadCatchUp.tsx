import { useAtomValue } from "@effect/atom-react";
import { catchUpOfferLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";

import { leadThreads } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { useLeadThreadActions } from "./useLeadThreadActions";

/** Offers a summary to a user who comes back to a lead with news in it. */
export function LeadCatchUp({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const offer = useAtomValue(leadThreads.catchUpOfferAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const { catchUp, dismissCatchUp } = useLeadThreadActions();
  if (offer === null || !canOperate) return null;
  return (
    <div
      data-testid="lead-catch-up"
      className="mb-2 flex min-h-10 items-center gap-2 rounded-xl border bg-card ps-3 pe-1.5 text-sm"
    >
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {m(catchUpOfferLabel(offer))}
      </span>
      <Button size="sm" variant="outline" onClick={() => void catchUp(threadRef)}>
        <T>Catch me up</T>
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={gt`Dismiss catching up`}
        onClick={() => void dismissCatchUp(threadRef)}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}
