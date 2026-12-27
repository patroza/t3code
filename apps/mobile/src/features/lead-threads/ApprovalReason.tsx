/** Fork: why an approval that was decided here is open again. */
import { useAtomValue } from "@effect/atom-react";
import { approvalReasonAtom } from "@t3tools/client-runtime/state/card-answers";

import { AppText as Text } from "../../components/ui/AppText";

export function ApprovalReason(props: { readonly requestId: string }) {
  const reason = useAtomValue(approvalReasonAtom(props.requestId));
  return reason === null ? null : (
    <Text
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="text-sm text-danger-foreground"
    >
      {reason}
    </Text>
  );
}
