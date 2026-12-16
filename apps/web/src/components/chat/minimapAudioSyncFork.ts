import { isElectron } from "~/env";

/**
 * Electron's desktop loopback audio exists only on macOS and Windows. On Linux the request
 * opens the screen-share portal (Hyprland and other Wayland compositors) and never yields a
 * "System Audio" track, so minimap sync starts off there; the setting can still turn it on.
 */
export function minimapAudioSyncDefaultFor(electron: boolean, userAgent: string): boolean {
  return electron && !/\bLinux\b/.test(userAgent);
}

export const minimapAudioSyncDefault = minimapAudioSyncDefaultFor(
  isElectron,
  typeof navigator === "undefined" ? "" : navigator.userAgent,
);
