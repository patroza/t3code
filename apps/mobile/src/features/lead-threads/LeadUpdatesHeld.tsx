import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { leadThreads } from "../../state/leadThreads";

/** Says why a lead stands still when its held queue shows nothing. The composer has Resume. */
export function LeadUpdatesHeld({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  if (!useAtomValue(leadThreads.updatesHeldAtom(threadRef))) return null;
  return (
    <View testID="lead-updates-held" className="border-b border-border px-4 py-2.5">
      <Text className="text-xs text-foreground-muted">
        <T>Updates from threads are on hold</T>
      </Text>
    </View>
  );
}
