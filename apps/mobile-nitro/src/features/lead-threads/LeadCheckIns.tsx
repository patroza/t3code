import { useAtomValue } from "@effect/atom-react";
import { checkInMenuId, leadCheckInLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { leadThreadMenu } from "./leadThreadMenu.ts";

/** How often the lead reports by itself. */
export function LeadCheckIns({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { checkIns } = useAtomValue(leadThreads.actionsAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (!canOperate || checkIns.length === 0) return null;
  const pace = m(leadCheckInLabel(checkIns));
  return (
    <View
      layout={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 4,
        paddingRight: 4,
      }}
    >
      <Text fontSize={12} color={theme.muted} layout={{ flex: 1 }}>
        {m(msg("Check-ins"))}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        {pace}
      </Text>
      <Icon name="chevron.down" size={11} color={theme.iconMuted} />
      <MenuOverlay
        accessibilityTitle={m(msg`Check-ins: ${{ pace }}`)}
        items={checkIns.map(({ id, label, current }) => ({
          id: checkInMenuId(id),
          title: m(label),
          subtitle: "",
          group: "",
          on: current === true,
        }))}
        onSelect={(id) => leadThreadMenu.run(threadRef, id, m)}
      />
    </View>
  );
}
