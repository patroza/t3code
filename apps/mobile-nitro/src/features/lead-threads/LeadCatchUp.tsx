import { useAtomValue } from "@effect/atom-react";
import { catchUpOfferLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useLeadCatchUp } from "./useLeadCatchUp.ts";

/** Offers a summary to a user who comes back to a lead with news in it. */
export function LeadCatchUp(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const offer = useAtomValue(leadThreads.catchUpOfferAtom(props.threadRef));
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { catchUp, dismissCatchUp } = useLeadCatchUp();
  if (offer === null || !canOperate) return null;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", paddingLeft: 4 }}>
      <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
        {m(catchUpOfferLabel(offer))}
      </Text>
      <Pressable
        accessibilityTitle={m(msg("Catch me up"))}
        onPress={() => void catchUp(props.threadRef)}
        layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
      >
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("Catch me up"))}
        </Text>
      </Pressable>
      <Pressable
        accessibilityTitle={m(msg("Dismiss catching up"))}
        onPress={() => void dismissCatchUp(props.threadRef)}
        layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="xmark" size={12} color={theme.iconMuted} />
      </Pressable>
    </View>
  );
}
