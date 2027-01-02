import { useAtomValue } from "@effect/atom-react";
import { catchUpOfferLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { leadThreads } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { useLeadCatchUp } from "./useLeadCatchUp";

/** Offers a summary to a user who comes back to a lead with news in it. */
export function LeadCatchUp({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const offer = useAtomValue(leadThreads.catchUpOfferAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const { catchUp, dismissCatchUp } = useLeadCatchUp();
  if (offer === null || !canOperate) return null;
  return (
    <View className="min-h-11 flex-row items-center border-b border-border pl-4">
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        {m(catchUpOfferLabel(offer))}
      </Text>
      <Pressable
        testID="lead-catch-up"
        accessibilityRole="button"
        className="min-h-11 justify-center px-3 active:opacity-70"
        onPress={() => void catchUp(threadRef)}
      >
        <Text className="font-t3-bold text-sm">
          <T>Catch me up</T>
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss catching up`}
        className="size-11 items-center justify-center active:opacity-70"
        onPress={() => void dismissCatchUp(threadRef)}
      >
        <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </View>
  );
}
