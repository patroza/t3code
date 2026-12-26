import { useAtomValue } from "@effect/atom-react";
import { checkInMenuId, leadCheckInLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { leadThreads } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { leadThreadMenu } from "./leadThreadMenu";

/** How often the lead reports by itself. */
export function LeadCheckIns({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const { checkIns } = useAtomValue(leadThreads.actionsAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (!canOperate || checkIns.length === 0) return null;
  const pace = m(leadCheckInLabel(checkIns));
  return (
    <Menu
      accessible
      accessibilityLabel={gt`Check-ins: ${{ pace }}`}
      accessibilityRole="button"
      actions={checkIns.map(({ id, label, current }) => ({
        id: checkInMenuId(id),
        title: m(label),
        state: current ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => leadThreadMenu.run(threadRef, nativeEvent.event, m)}
    >
      <View testID="lead-check-ins" className="min-h-11 flex-row items-center gap-1.5 px-1">
        <Text className="flex-1 text-xs text-foreground-muted">
          <T>Check-ins</T>
        </Text>
        <Text className="text-xs text-foreground-muted">{pace}</Text>
        <SymbolView name="chevron.down" size={11} tintColorClassName="accent-foreground-muted" />
      </View>
    </Menu>
  );
}
