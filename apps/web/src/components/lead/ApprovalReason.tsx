/** Fork: why an approval that was decided here is open again. */
import { useAtomValue } from "@effect/atom-react";
import { approvalReasonAtom } from "@t3tools/client-runtime/state/card-answers";

export function ApprovalReason({ requestId }: { requestId: string }) {
  const reason = useAtomValue(approvalReasonAtom(requestId));
  return reason === null ? null : (
    <p role="alert" className="w-full text-xs text-destructive">
      {reason}
    </p>
  );
}
