/**
 * Fork: exposes system-wide idle time to the renderer for lead notification routing.
 * Returns null when the host cannot reliably report system idle time (for example Wayland without
 * `ext_idle_notifier_v1`), so the renderer falls back to in-app input rather than reporting 0 forever.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import { GET_SYSTEM_IDLE_MS_CHANNEL } from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  isWaylandSession,
  resolveWaylandSocketPath,
  startWaylandIdleMonitor,
  type WaylandIdleMonitor,
} from "./waylandIdleFork.ts";

const IDLE_THRESHOLD_SECONDS = 180;
/** Well above the server's 3-minute idle threshold so locked/sleeping hosts fall back immediately. */
export const LOCKED_IDLE_MS = 24 * 60 * 60 * 1_000;

export const makeSystemIdleReader = Effect.fn("desktop.ipc.makeSystemIdleReader")(function* () {
  // Optional so upstream desktop tests that mock DesktopApp without ElectronPowerMonitor stay untouched.
  const powerMonitor = Option.getOrNull(
    yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor),
  );
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  let locked = false;
  let suspended = false;
  if (powerMonitor !== null) {
    yield* powerMonitor.onSimpleEvent("lock-screen", () => {
      locked = true;
    });
    yield* powerMonitor.onSimpleEvent("unlock-screen", () => {
      locked = false;
    });
    yield* powerMonitor.onSimpleEvent("suspend", () => {
      suspended = true;
    });
    yield* powerMonitor.onSimpleEvent("resume", () => {
      suspended = false;
    });
  }

  const isWayland = platform === "linux" && isWaylandSession(env);
  const waylandSocket = isWayland ? resolveWaylandSocketPath(env) : null;
  let waylandMonitor: WaylandIdleMonitor | null = null;
  if (waylandSocket !== null) {
    waylandMonitor = startWaylandIdleMonitor({ socketPath: waylandSocket });
    yield* Effect.addFinalizer(() => Effect.sync(() => waylandMonitor?.close()));
  }

  return Effect.fn("desktop.ipc.getSystemIdleMs")(function* () {
    if (locked || suspended) return LOCKED_IDLE_MS;
    const state =
      powerMonitor === null ? null : yield* powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SECONDS);
    if (state === "locked") return LOCKED_IDLE_MS;
    if (isWayland) {
      // On Linux Wayland, Electron's powerMonitor.getSystemIdleTime() stays stuck at 0
      // without Mutter/ScreenSaver, so never fall through to it.
      return waylandMonitor?.readIdleMs() ?? null;
    }
    if (powerMonitor === null || state === "unknown") return null;
    const seconds = yield* powerMonitor.getSystemIdleTime;
    return Math.max(0, Math.round(seconds * 1_000));
  });
});

export const installSystemIdle = Effect.fn("desktop.ipc.installSystemIdle")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const readSystemIdleMs = yield* makeSystemIdleReader();
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: GET_SYSTEM_IDLE_MS_CHANNEL,
      payload: Schema.Void,
      result: Schema.NullOr(Schema.Number),
      handler: readSystemIdleMs,
    }),
  );
});
