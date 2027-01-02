/** Fork: Settings, Notifications in a build without T3 Connect, which has only the lead switches. */
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { leadPush, supportsLeadPush } from "../../state/leadPush";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { LeadPushSettings } from "./LeadPushSettings";

/** LocalSettingsRouteScreen's hook: the row that opens the screen below. */
export const leadPushSettingsRows = (label: string) =>
  supportsLeadPush()
    ? [
        {
          id: "SettingsNotifications",
          icon: "bell.badge",
          label,
          target: "SettingsNotifications",
        } as const,
      ]
    : [];

/** Which servers cannot notify, so that a missing switch is no riddle. */
function LeadPushAvailability() {
  const gt = useGT();
  const connected = useAtomValue(leadPush.serversAtom).filter((server) => server.connected);
  const missing = connected.filter(({ sends }) => !sends).map(({ label }) => label);
  if (connected.length > 0 && missing.length === 0) return null;
  return (
    <Text className="px-1 text-sm text-foreground-muted">
      {connected.length === 0
        ? gt`No server is connected. Notifications come from your servers, so connect to one first.`
        : gt`Can't notify you yet: ${{ servers: missing.join(", ") }}. To change that, add lead_push to T3CODE_FEATURE_FLAGS there and restart the server.`}
    </Text>
  );
}

export function LeadPushScreen() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
      >
        <LeadPushSettings />
        <LeadPushAvailability />
      </ScrollView>
    </SettingsScreen>
  );
}
