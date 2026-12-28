import { useAtomValue } from "@effect/atom-react";
import { leadPushBehind } from "@t3tools/client-runtime/state/lead-push";
import { settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import type { LeadPushProblem } from "@t3tools/contracts/leadThreadRpc";
import * as Effect from "effect/Effect";
import { getMessages, msg, useGT } from "gt-react-native";
import { useState } from "react";
import { Linking } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  leadPush,
  readLeadPushToken,
  supportsLeadPush,
  updateLeadPush,
} from "../../state/leadPush";
import { canAnswerOnNotification } from "./leadAnswer";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

async function turnOn(): Promise<void> {
  const m = await getMessages();
  const permission = await settleAsyncResult(() =>
    runtime.runPromiseExit(requestAgentNotificationPermission),
  );
  if (permission._tag === "Failure" || permission.value.type !== "granted") {
    Dialog.alert(
      m(msg("Notifications disabled")),
      m(msg("Notifications were denied for this app. Open Settings to enable them.")),
      [
        { text: m(msg("Cancel")), style: "cancel" },
        { text: m(msg("Open Settings")), onPress: () => void Linking.openSettings() },
      ],
    );
    return;
  }
  try {
    await updateLeadPush({ on: true, token: await readLeadPushToken() });
  } catch (error) {
    console.warn("[lead-push] could not turn on", error);
    Dialog.alert(
      m(msg("Notifications unavailable")),
      m(msg("This phone could not be registered. Check your connection and try again.")),
    );
  }
}

async function sendTest(token: string): Promise<void> {
  const m = await getMessages();
  const setting = appAtomRegistry.get(leadPush.settingAtom);
  const servers = appAtomRegistry
    .get(leadPush.serversAtom)
    .filter(
      ({ environmentId, connected }) =>
        connected && setting?.servers[environmentId]?.confirmed === true,
    );
  const reason = (problem: LeadPushProblem | "failed"): string => {
    switch (problem) {
      case "apple-key":
        return m(msg("the app's Expo project has no Apple push key yet"));
      case "unregistered":
        return m(msg("this phone is not registered, so turn the switch off and on"));
      case "unreachable":
        return m(msg("Expo could not be reached"));
      case "refused":
        return m(msg("Expo did not accept it"));
      case "failed":
        return m(msg("the server did not answer"));
    }
  };
  const results = await Promise.all(
    servers.map(async ({ environmentId, label }) => {
      const result = await settleAsyncResult(() =>
        Effect.runPromiseExit(
          leadPush.test.run(appAtomRegistry, { environmentId, input: { token } }),
        ),
      );
      const problem = result._tag === "Success" ? result.value.problem : "failed";
      return `${label}: ${problem === null ? m(msg("sent")) : reason(problem)}`;
    }),
  );
  Dialog.alert(
    m(msg("Test notification")),
    results.length === 0
      ? m(msg("No server that sends notifications is connected."))
      : results.join("\n"),
  );
}

/** Mounted in Settings, Notifications. Hidden while no server has the feature. */
export function LeadPushSettings() {
  const gt = useGT();
  const setting = useAtomValue(leadPush.settingAtom);
  const servers = useAtomValue(leadPush.serversAtom);
  const [turning, setTurning] = useState<boolean | null>(null);
  const [testing, setTesting] = useState(false);
  if (!supportsLeadPush() || setting === null) return null;
  const { on, includeQuestion, token } = setting;
  if (!on && !servers.some(({ sends }) => sends) && Object.keys(setting.servers).length === 0) {
    return null;
  }
  const behind = turning === null ? leadPushBehind(setting, servers).join(", ") : "";
  const status =
    behind === ""
      ? gt`Once for each question or approval under your leads.`
      : on
        ? gt`Not up to date on ${{ servers: behind }}. This follows when the app reaches it.`
        : gt`Still on for ${{ servers: behind }}, which can't be reached. It is turned off when the app reaches it.`;

  const toggle = (value: boolean) => {
    setTurning(value);
    void (value ? turnOn() : updateLeadPush({ on: false })).finally(() => setTurning(null));
  };

  return (
    <SettingsSection title={gt`Leads`}>
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt`Notify me when a lead needs me`}
        subtitle={status}
        disabled={turning !== null}
        value={turning ?? on}
        onValueChange={toggle}
      />
      {on ? (
        <SettingsSwitchRow
          icon="text.bubble"
          label={gt`Show the question`}
          subtitle={
            canAnswerOnNotification
              ? gt`You can then answer on the notification, also on an Apple Watch. The text passes through Expo and Apple.`
              : gt`Its text then passes through Expo and Apple. Otherwise only the lead's name does.`
          }
          value={includeQuestion}
          onValueChange={(value) => void updateLeadPush({ includeQuestion: value })}
        />
      ) : null}
      {on && token !== null ? (
        <SettingsRow
          icon="square.and.arrow.up"
          label={gt`Send a test notification`}
          disabled={testing || turning !== null}
          onPress={() => {
            setTesting(true);
            void sendTest(token).finally(() => setTesting(false));
          }}
        />
      ) : null}
    </SettingsSection>
  );
}
