/**
 * Fork: minimal Wayland `ext_idle_notifier_v1` client for system-wide idle time on compositors
 * (such as Hyprland and Sway) where Electron's `powerMonitor.getSystemIdleTime()` always returns 0.
 */
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolve WAYLAND_DISPLAY relative to XDG_RUNTIME_DIR.
import * as NodePath from "node:path";

const WL_DISPLAY_ID = 1;
const WL_REGISTRY_ID = 2;
const WL_SYNC_CALLBACK_ID = 3;
const WL_SEAT_ID = 4;
const EXT_IDLE_NOTIFIER_ID = 5;
const EXT_IDLE_NOTIFICATION_ID = 6;

const EXT_IDLE_NOTIFIER_MIN_VERSION = 2;
const EXT_IDLE_NOTIFIER_GET_INPUT_IDLE_OPCODE = 2;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_BUFFER_BYTES = 64 * 1024;

export function isWaylandSession(env: NodeJS.ProcessEnv): boolean {
  return (
    Boolean(env.WAYLAND_DISPLAY?.trim()) || env.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland"
  );
}

export interface WaylandIdleMonitor {
  /** Null when the compositor does not expose `ext_idle_notifier_v1` or the connection closed. */
  readonly readIdleMs: (now?: number) => number | null;
  readonly close: () => void;
}

function encodeMessage(objectId: number, opcode: number, payload?: Buffer): Buffer {
  const body = payload ?? Buffer.alloc(0);
  const size = 8 + body.length;
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(objectId, 0);
  header.writeUInt32LE(((size << 16) | opcode) >>> 0, 4);
  return body.length === 0 ? header : Buffer.concat([header, body]);
}

function encodeString(value: string): Buffer {
  const bytes = Buffer.from(`${value}\0`, "utf8");
  const paddedLength = (bytes.length + 3) & ~3;
  const buffer = Buffer.alloc(4 + paddedLength);
  buffer.writeUInt32LE(bytes.length, 0);
  bytes.copy(buffer, 4);
  return buffer;
}

function encodeBind(name: number, iface: string, version: number, newId: number): Buffer {
  const nameBuf = Buffer.allocUnsafe(4);
  nameBuf.writeUInt32LE(name, 0);
  const versionBuf = Buffer.allocUnsafe(4);
  versionBuf.writeUInt32LE(version, 0);
  const idBuf = Buffer.allocUnsafe(4);
  idBuf.writeUInt32LE(newId, 0);
  return encodeMessage(
    WL_REGISTRY_ID,
    0,
    Buffer.concat([nameBuf, encodeString(iface), versionBuf, idBuf]),
  );
}

export function resolveWaylandSocketPath(env: NodeJS.ProcessEnv): string | null {
  const display = env.WAYLAND_DISPLAY?.trim();
  if (!display) return null;
  if (display.startsWith("/")) return display;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (!runtimeDir) return null;
  return NodePath.join(runtimeDir, display);
}

export function startWaylandIdleMonitor(options: {
  readonly socketPath: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}): WaylandIdleMonitor {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let available = false;
  let idleSinceMs: number | null = null;
  let closed = false;
  let seatName: number | null = null;
  let idleNotifierName: number | null = null;
  let idleNotifierVersion = 0;
  let buffer: Buffer = Buffer.alloc(0);

  const socket = NodeNet.createConnection(options.socketPath);
  socket.unref();

  const stop = () => {
    if (closed) return;
    closed = true;
    available = false;
    idleSinceMs = null;
    buffer = Buffer.alloc(0);
    socket.destroy();
  };

  socket.on("error", stop);
  socket.on("end", stop);
  socket.on("close", () => {
    available = false;
    idleSinceMs = null;
    closed = true;
    buffer = Buffer.alloc(0);
  });

  socket.on("connect", () => {
    const getRegistry = Buffer.allocUnsafe(4);
    getRegistry.writeUInt32LE(WL_REGISTRY_ID, 0);
    const sync = Buffer.allocUnsafe(4);
    sync.writeUInt32LE(WL_SYNC_CALLBACK_ID, 0);
    socket.write(
      Buffer.concat([
        encodeMessage(WL_DISPLAY_ID, 1, getRegistry),
        encodeMessage(WL_DISPLAY_ID, 0, sync),
      ]),
    );
  });

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_BUFFER_BYTES) {
      stop();
      return;
    }
    while (buffer.length >= 8) {
      const objectId = buffer.readUInt32LE(0);
      const word = buffer.readUInt32LE(4);
      const size = word >>> 16;
      const opcode = word & 0xffff;
      if (size < 8 || (size & 3) !== 0 || size > MAX_BUFFER_BYTES) {
        stop();
        return;
      }
      if (buffer.length < size) break;
      const payload = buffer.subarray(8, size);
      buffer = buffer.subarray(size);

      if (objectId === WL_DISPLAY_ID && opcode === 0) {
        stop();
        return;
      }
      if (objectId === WL_REGISTRY_ID && opcode === 0 && payload.length >= 12) {
        const name = payload.readUInt32LE(0);
        const strLen = payload.readUInt32LE(4);
        const padded = (strLen + 3) & ~3;
        if (strLen === 0 || 8 + padded + 4 > payload.length) continue;
        const iface = payload.subarray(8, 8 + strLen - 1).toString("utf8");
        const version = payload.readUInt32LE(8 + padded);
        if (iface === "wl_seat" && seatName === null) seatName = name;
        else if (iface === "ext_idle_notifier_v1" && idleNotifierName === null) {
          idleNotifierName = name;
          idleNotifierVersion = version;
        }
      } else if (objectId === WL_SYNC_CALLBACK_ID && opcode === 0) {
        // Require v2 for get_input_idle_notification, which ignores idle inhibitors.
        if (
          seatName === null ||
          idleNotifierName === null ||
          idleNotifierVersion < EXT_IDLE_NOTIFIER_MIN_VERSION
        ) {
          stop();
          return;
        }
        const getNotification = Buffer.allocUnsafe(12);
        getNotification.writeUInt32LE(EXT_IDLE_NOTIFICATION_ID, 0);
        getNotification.writeUInt32LE(timeoutMs, 4);
        getNotification.writeUInt32LE(WL_SEAT_ID, 8);
        socket.write(
          Buffer.concat([
            encodeBind(seatName, "wl_seat", 1, WL_SEAT_ID),
            encodeBind(
              idleNotifierName,
              "ext_idle_notifier_v1",
              EXT_IDLE_NOTIFIER_MIN_VERSION,
              EXT_IDLE_NOTIFIER_ID,
            ),
            encodeMessage(
              EXT_IDLE_NOTIFIER_ID,
              EXT_IDLE_NOTIFIER_GET_INPUT_IDLE_OPCODE,
              getNotification,
            ),
          ]),
        );
        available = true;
      } else if (objectId === EXT_IDLE_NOTIFICATION_ID) {
        if (opcode === 0) idleSinceMs = now() - timeoutMs;
        else if (opcode === 1) idleSinceMs = null;
      }
    }
  });

  return {
    readIdleMs: (at = now()) => {
      if (!available) return null;
      return idleSinceMs === null ? 0 : Math.max(0, Math.round(at - idleSinceMs));
    },
    close: stop,
  };
}
