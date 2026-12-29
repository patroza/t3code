// oxlint-disable-next-line effecttsgo/node-builtin-import -- Clean up temp socket directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temp socket path for Wayland monitor tests.
import * as NodePath from "node:path";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import { LOCKED_IDLE_MS, makeSystemIdleReader } from "./systemIdleFork.ts";
import { startWaylandIdleMonitor } from "./waylandIdleFork.ts";

function encodeEvent(objectId: number, opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const size = 8 + payload.length;
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(objectId, 0);
  header.writeUInt32LE(((size << 16) | opcode) >>> 0, 4);
  return Buffer.concat([header, payload]);
}

function encodeGlobal(name: number, iface: string, version: number): Buffer {
  const bytes = Buffer.from(`${iface}\0`, "utf8");
  const padded = (bytes.length + 3) & ~3;
  const payload = Buffer.alloc(8 + padded + 4);
  payload.writeUInt32LE(name, 0);
  payload.writeUInt32LE(bytes.length, 4);
  bytes.copy(payload, 8);
  payload.writeUInt32LE(version, 8 + padded);
  return encodeEvent(2, 0, payload);
}

describe("waylandIdleFork", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("tracks idled and resumed events from ext_idle_notifier_v1", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wayland-idle-"));
    const socketPath = NodePath.join(dir, "wayland-test");
    let clientSocket: NodeNet.Socket | null = null;
    let notificationSubscribed = false;

    const server = NodeNet.createServer((socket) => {
      clientSocket = socket;
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 8) {
          const objId = buf.readUInt32LE(0);
          const word = buf.readUInt32LE(4);
          const size = word >>> 16;
          const opcode = word & 0xffff;
          if (size < 8 || buf.length < size) break;
          buf = buf.subarray(size);
          if (objId === 1 && opcode === 0) {
            socket.write(
              Buffer.concat([
                encodeGlobal(1, "wl_seat", 9),
                encodeGlobal(25, "ext_idle_notifier_v1", 2),
                encodeEvent(3, 0, Buffer.alloc(4)),
              ]),
            );
          } else if (objId === 5 && opcode === 2) {
            notificationSubscribed = true;
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      clientSocket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    let now = 100_000;
    const monitor = startWaylandIdleMonitor({ socketPath, timeoutMs: 5_000, now: () => now });
    cleanups.push(async () => monitor.close());

    await expect.poll(() => notificationSubscribed).toBe(true);
    expect(monitor.readIdleMs(now)).toBe(0);

    now = 110_000;
    clientSocket!.write(encodeEvent(6, 0));
    await expect.poll(() => monitor.readIdleMs(now)).toBe(5_000);

    now = 310_000;
    expect(monitor.readIdleMs(now)).toBe(205_000);

    clientSocket!.write(encodeEvent(6, 1));
    await expect.poll(() => monitor.readIdleMs(now)).toBe(0);

    // Dropping the Wayland connection must immediately report unknown (null), never a frozen 0.
    clientSocket!.destroy();
    await expect.poll(() => monitor.readIdleMs(now)).toBeNull();
  });

  it("returns null when ext_idle_notifier_v1 is only version 1 (affected by idle inhibitors)", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wayland-v1-idle-"));
    const socketPath = NodePath.join(dir, "wayland-test");
    let clientClosed = false;

    const server = NodeNet.createServer((socket) => {
      socket.on("close", () => {
        clientClosed = true;
      });
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 8) {
          const objId = buf.readUInt32LE(0);
          const word = buf.readUInt32LE(4);
          const size = word >>> 16;
          const opcode = word & 0xffff;
          if (size < 8 || buf.length < size) break;
          buf = buf.subarray(size);
          if (objId === 1 && opcode === 0) {
            socket.write(
              Buffer.concat([
                encodeGlobal(1, "wl_seat", 9),
                encodeGlobal(25, "ext_idle_notifier_v1", 1),
                encodeEvent(3, 0, Buffer.alloc(4)),
              ]),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    const monitor = startWaylandIdleMonitor({ socketPath });
    cleanups.push(async () => monitor.close());

    await expect.poll(() => clientClosed).toBe(true);
    expect(monitor.readIdleMs()).toBeNull();
  });

  it("closes and returns null on an invalid frame size below 8", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wayland-bad-frame-"));
    const socketPath = NodePath.join(dir, "wayland-test");
    let clientClosed = false;

    const server = NodeNet.createServer((socket) => {
      socket.on("close", () => {
        clientClosed = true;
      });
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 8) {
          const objId = buf.readUInt32LE(0);
          const word = buf.readUInt32LE(4);
          const size = word >>> 16;
          const opcode = word & 0xffff;
          if (size < 8 || buf.length < size) break;
          buf = buf.subarray(size);
          if (objId === 1 && opcode === 0) {
            const malformed = Buffer.allocUnsafe(8);
            malformed.writeUInt32LE(1, 0);
            malformed.writeUInt32LE((4 << 16) | 0, 4);
            socket.write(malformed);
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    const monitor = startWaylandIdleMonitor({ socketPath });
    cleanups.push(async () => monitor.close());

    await expect.poll(() => clientClosed).toBe(true);
    expect(monitor.readIdleMs()).toBeNull();
  });

  it("returns null when the compositor does not advertise ext_idle_notifier_v1", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wayland-no-idle-"));
    const socketPath = NodePath.join(dir, "wayland-test");
    let clientClosed = false;

    const server = NodeNet.createServer((socket) => {
      socket.on("close", () => {
        clientClosed = true;
      });
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 8) {
          const objId = buf.readUInt32LE(0);
          const word = buf.readUInt32LE(4);
          const size = word >>> 16;
          const opcode = word & 0xffff;
          if (size < 8 || buf.length < size) break;
          buf = buf.subarray(size);
          if (objId === 1 && opcode === 0) {
            socket.write(
              Buffer.concat([encodeGlobal(1, "wl_seat", 9), encodeEvent(3, 0, Buffer.alloc(4))]),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    const monitor = startWaylandIdleMonitor({ socketPath });
    cleanups.push(async () => monitor.close());

    await expect.poll(() => clientClosed).toBe(true);
    expect(monitor.readIdleMs()).toBeNull();
  });
});

describe("makeSystemIdleReader", () => {
  effectIt.effect(
    "reports powerMonitor idle ms on desktop and immediately falls back when locked or suspended",
    () => {
      const listeners = new Map<string, () => void>();
      let idleSeconds = 12;
      let idleState: ElectronPowerMonitor.ElectronIdleState = "active";

      const powerLayer = Layer.succeed(
        ElectronPowerMonitor.ElectronPowerMonitor,
        ElectronPowerMonitor.ElectronPowerMonitor.of({
          isOnBatteryPower: Effect.succeed(false),
          getSystemIdleTime: Effect.sync(() => idleSeconds),
          getSystemIdleState: () => Effect.sync(() => idleState),
          getCurrentThermalState: Effect.succeed("nominal"),
          onSimpleEvent: (eventName, listener) =>
            Effect.sync(() => {
              listeners.set(eventName, listener);
            }),
          onThermalStateChange: () => Effect.void,
          onSpeedLimitChange: () => Effect.void,
        }),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const readSystemIdleMs = yield* makeSystemIdleReader();

          expect(yield* readSystemIdleMs()).toBe(12_000);

          listeners.get("lock-screen")?.();
          expect(yield* readSystemIdleMs()).toBe(LOCKED_IDLE_MS);
          listeners.get("unlock-screen")?.();
          expect(yield* readSystemIdleMs()).toBe(12_000);

          listeners.get("suspend")?.();
          expect(yield* readSystemIdleMs()).toBe(LOCKED_IDLE_MS);
          listeners.get("resume")?.();

          idleState = "locked";
          expect(yield* readSystemIdleMs()).toBe(LOCKED_IDLE_MS);

          idleState = "unknown";
          expect(yield* readSystemIdleMs()).toBeNull();
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            powerLayer,
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Environment, {}),
          ),
        ),
      );
    },
  );

  effectIt.effect(
    "never falls back to powerMonitor on Linux Wayland when no socket path is available",
    () => {
      let getSystemIdleTimeCalls = 0;

      const powerLayer = Layer.succeed(
        ElectronPowerMonitor.ElectronPowerMonitor,
        ElectronPowerMonitor.ElectronPowerMonitor.of({
          isOnBatteryPower: Effect.succeed(false),
          getSystemIdleTime: Effect.sync(() => {
            getSystemIdleTimeCalls += 1;
            return 0;
          }),
          getSystemIdleState: () => Effect.succeed("active"),
          getCurrentThermalState: Effect.succeed("nominal"),
          onSimpleEvent: () => Effect.void,
          onThermalStateChange: () => Effect.void,
          onSpeedLimitChange: () => Effect.void,
        }),
      );

      return Effect.gen(function* () {
        for (const env of [{ XDG_SESSION_TYPE: "wayland" }, { WAYLAND_DISPLAY: "wayland-1" }]) {
          const idleMs = yield* Effect.scoped(
            Effect.gen(function* () {
              const readSystemIdleMs = yield* makeSystemIdleReader();
              return yield* readSystemIdleMs();
            }),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                powerLayer,
                Layer.succeed(HostProcess.Platform, "linux"),
                Layer.succeed(HostProcess.Environment, env),
              ),
            ),
          );
          expect(idleMs).toBeNull();
        }
        expect(getSystemIdleTimeCalls).toBe(0);
      });
    },
  );
});
