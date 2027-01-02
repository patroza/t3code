/** Fork: this phone's switch for being notified when a lead needs the user. */
import {
  answerAddresses,
  clearHandledNotices,
  createLeadPush,
  startLeadPush,
} from "@t3tools/client-runtime/state/lead-push";
import { onForgetCardAnswers } from "@t3tools/client-runtime/state/card-answer-state";
import { settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AppState, Platform } from "react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { whenProtectedDataAvailable } from "../lib/protectedData";
import {
  canAnswerOnNotification,
  forgetAnswerKeys,
  noteAnswerKey,
  registerAnswerButtons,
} from "../features/lead-threads/leadAnswer";
import { appAtomRegistry } from "./atom-registry";
import { environmentCatalog } from "../connection/catalog";
import { leadThreads } from "./leadThreads";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";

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

/** The safety net for silent messages Apple did not deliver, and for builds that cannot take them. */
async function clearHandled(): Promise<void> {
  await clearHandledNotices({
    presented: async () =>
      (await Notifications.getPresentedNotificationsAsync()).map(({ request }) => ({
        identifier: request.identifier,
        data: request.content.data,
      })),
    dismiss: (identifier) => Notifications.dismissNotificationAsync(identifier),
    isConnected: (environmentId) =>
      appAtomRegistry
        .get(leadPush.serversAtom)
        .some((server) => server.environmentId === environmentId && server.connected),
    over: async (environmentId, ids) => {
      const result = await settleAsyncResult(() =>
        Effect.runPromiseExit(
          leadPush.over.run(appAtomRegistry, { environmentId, input: { ids: ids.slice(0, 100) } }),
        ),
      );
      return result._tag === "Success" ? result.value.ids : null;
    },
  });
}

/** While the app is on screen: when it comes up, a server connects, or something was answered. */
function keepNoticesCurrent(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    if (AppState.currentState !== "active") return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void clearHandled().catch((error: unknown) =>
        console.warn("[lead-push] could not clear old notifications", error),
      );
    }, 1_000);
  };
  const stops = [
    appAtomRegistry.subscribe(leadPush.serversAtom, soon),
    appAtomRegistry.subscribe(leadThreads.needsYouCountAtom, soon),
  ];
  const appState = AppState.addEventListener("change", soon);
  soon();
  return () => {
    clearTimeout(timer);
    for (const stop of stops) stop();
    appState.remove();
  };
}

let push: ReturnType<typeof startLeadPush> | null = null;

/** When a server is removed from the app, its key goes with it. */
const forgetAnswerKey = async (environmentId: EnvironmentId) =>
  noteAnswerKey(environmentId, undefined, []);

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
      // Before the server hears of it, so that no button works once the switch is off.
      if (!input.on) noteAnswerKey(environmentId, undefined, []);
      const answers = input.on && canAnswerOnNotification ? { answers: true } : {};
      const result = await settleAsyncResult(() =>
        Effect.runPromiseExit(
          leadPush.send.run(appAtomRegistry, { environmentId, input: { ...input, ...answers } }),
        ),
      );
      if (result._tag !== "Success") return false;
      if (input.on) {
        const connection = Option.getOrNull(
          appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        const { entries } = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
        noteAnswerKey(
          environmentId,
          entries.has(environmentId) ? result.value.answers : undefined,
          answerAddresses(connection?.httpBaseUrl ?? null, entries.get(environmentId)),
        );
      }
      return true;
    },
  });
  push = started;
  onForgetCardAnswers(forgetAnswerKey);
  const stopClearing = keepNoticesCurrent();
  void registerAnswerButtons().catch((error: unknown) =>
    console.warn("[lead-push] could not set up the buttons", error),
  );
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
    stopClearing();
    started.dispose();
    push = null;
  };
}

export const updateLeadPush: ReturnType<typeof startLeadPush>["update"] = (changes) => {
  if (changes.on === false) forgetAnswerKeys();
  return push === null ? Promise.resolve() : push.update(changes);
};
