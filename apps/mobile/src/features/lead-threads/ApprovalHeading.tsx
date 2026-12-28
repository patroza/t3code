import { approvalPlace, placeRequestAtom } from "@t3tools/client-runtime/state/question-place";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { useIsLeadThread } from "../../state/leadThreads";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { PlaceHeading } from "./CardFold";
import { SnoozeQuestionButton } from "./SnoozeQuestion";

export function ApprovalHeading(props: {
  readonly entry: ChildThreadApproval;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { title, thread, approval } = props.entry;
  return (
    <View className="flex-row">
      <PlaceHeading title={title} text={gt`Approval from ${{ title }}`} onPress={props.onPress} />
      <SnoozeQuestionButton thread={thread} requestId={approval.requestId} />
    </View>
  );
}

/** ChildThreadApprovals' hook: in a lead, an approval's heading leads to where it came up. */
export function useApprovalHeading(threadRef: ScopedThreadRef | null) {
  const isLead = useIsLeadThread(threadRef);
  const openThread = useOpenLinkedThread();
  return (entry: ChildThreadApproval): ReactNode =>
    isLead ? (
      <ApprovalHeading
        entry={entry}
        onPress={() => {
          appAtomRegistry.set(placeRequestAtom, approvalPlace(entry, Date.now()));
          openThread(entry.thread);
        }}
      />
    ) : undefined;
}
