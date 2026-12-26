/** Fork: this phone's switch for being notified when a lead needs the user. */
import { createLeadPush, startLeadPush } from "@t3tools/client-runtime/state/lead-push";
import { settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import * as Effect from "effect/Effect";
import { Platform } from "react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { whenProtectedDataAvailable } from "../lib/protectedData";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";

const STORAGE_KEY = "t3code.lead-push.v1";

export const leadPush = createLeadPush(connectionAtomRuntime, {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
});

/** Expo sends for its own projects only, and the Android app has no Firebase key there. */
const projectId = (): string | null => {
  const id: unknown = Constants.expoConfig?.extra?.eas?.projectId;
  return Platform.OS === "ios" && typeof id === "string" ? id : null;
};

export const supportsLeadPush = (): boolean =>
  projectId() !== null && Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;

/** Asks Expo for this phone's address, so it needs a connection and the user's permission. */
export async function readLeadPushToken(): Promise<string> {
  const id = projectId();
  if (id === null) throw new Error("This build has no Expo project.");
  return (await Notifications.getExpoPushTokenAsync({ projectId: id })).data;
}

let push: ReturnType<typeof startLeadPush> | null = null;

export function installLeadPush(): () => void {
  if (!supportsLeadPush()) return () => {};
  const started = startLeadPush({
    registry: appAtomRegistry,
    settingAtom: leadPush.settingAtom,
    serversAtom: leadPush.serversAtom,
    load: async () => {
      await whenProtectedDataAvailable();
      return SecureStore.getItemAsync(STORAGE_KEY);
    },
    save: (setting) =>
      SecureStore.setItemAsync(STORAGE_KEY, setting).catch((error: unknown) =>
        console.warn("[lead-push] could not store the setting", error),
      ),
    send: async (environmentId, input) => {
      const result = await settleAsyncResult(() =>
        Effect.runPromiseExit(leadPush.send.run(appAtomRegistry, { environmentId, input })),
      );
      return result._tag === "Success";
    },
  });
  push = started;
  void started.loaded.then(async () => {
    if (appAtomRegistry.get(leadPush.settingAtom)?.on !== true) return;
    // Restoring a backup or reinstalling gives the phone a new address.
    try {
      await started.update({ token: await readLeadPushToken() });
    } catch (error) {
      console.warn("[lead-push] could not read this phone's address", error);
    }
  });
  return () => {
    started.dispose();
    push = null;
  };
}

export const updateLeadPush: ReturnType<typeof startLeadPush>["update"] = (changes) =>
  push === null ? Promise.resolve() : push.update(changes);
