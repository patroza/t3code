import { approvalPlace, placeRequestAtom } from "@t3tools/client-runtime/state/question-place";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsLeadThread } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { PlaceHeading } from "./CardFold.tsx";
import { useOpenThread } from "./LeadThreadDock.tsx";

export function ApprovalHeading(props: { readonly title: string; readonly onPress: () => void }) {
  const m = useMessages();
  const { title } = props;
  return (
    <View layout={{ flexDirection: "row", paddingLeft: 4 }}>
      <PlaceHeading
        title={title}
        text={m(msg`Approval from ${{ title }}`)}
        onPress={props.onPress}
      />
    </View>
  );
}

/** ChildThreadApprovals' hook: in a lead, an approval's heading leads to where it came up. */
export function useApprovalHeading(threadRef: ScopedThreadRef) {
  const isLead = useIsLeadThread(threadRef);
  const openThread = useOpenThread();
  return (entry: ChildThreadApproval): ReactNode =>
    isLead ? (
      <ApprovalHeading
        title={entry.title}
        onPress={() => {
          appAtomRegistry.set(placeRequestAtom, approvalPlace(entry, Date.now()));
          openThread(entry.thread, entry.title);
        }}
      />
    ) : undefined;
}
