/**
 * Fork: the phone's own switch for being notified when a lead needs the user. Every server keeps
 * the phone's address itself, so the phone remembers which ones have it: a server it cannot reach
 * when the user turns this off stays on that list until it was told.
 */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { LEAD_THREAD_WS_METHODS, type LeadPushSetInput } from "@t3tools/contracts/leadThreadRpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

const MAX_ADDRESSES = 6;

const LeadPushSetting = Schema.Struct({
  on: Schema.Boolean,
  includeQuestion: Schema.Boolean,
  token: Schema.NullOr(Schema.String),
  /** The servers that have, or may have, this phone's address. */
  servers: Schema.Record(
    Schema.String,
    Schema.Struct({
      label: Schema.String,
      token: Schema.String,
      includeQuestion: Schema.Boolean,
      /** False until the server answered: a lost answer may still have turned it on. */
      confirmed: Schema.Boolean,
    }),
  ),
});
export type LeadPushSetting = typeof LeadPushSetting.Type;
const LeadPushSettingJson = Schema.fromJsonString(LeadPushSetting);
const decodeSetting = Schema.decodeUnknownOption(LeadPushSettingJson);
const encodeSetting = Schema.encodeSync(LeadPushSettingJson);

const OFF: LeadPushSetting = { on: false, includeQuestion: false, token: null, servers: {} };

export interface LeadPushServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  /** The server has the feature switched on. */
  readonly sends: boolean;
}

/** What a reachable server has to hear, if anything. An old address goes before the new one. */
function nextInput(setting: LeadPushSetting, server: LeadPushServer): LeadPushSetInput | null {
  const { on, token, includeQuestion } = setting;
  const known = setting.servers[server.environmentId];
  if (known !== undefined && (!on || known.token !== token)) {
    return { token: known.token, on: false, includeQuestion: false };
  }
  return on && token !== null && server.sends ? { token, on: true, includeQuestion } : null;
}

/** The servers that do not do yet what the switches say. */
export function leadPushBehind(
  setting: LeadPushSetting,
  servers: ReadonlyArray<LeadPushServer>,
): ReadonlyArray<string> {
  if (!setting.on) return Object.values(setting.servers).map(({ label }) => label);
  return servers.flatMap(({ environmentId, label, sends }) => {
    const known = setting.servers[environmentId];
    const done =
      known?.confirmed === true &&
      known.token === setting.token &&
      known.includeQuestion === setting.includeQuestion;
    return sends && !done ? [label] : [];
  });
}

export function createLeadPush<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly serverConfigsAtom: Atom.Atom<
      ReadonlyMap<EnvironmentId, Pick<ServerConfig, "featureFlags" | "environment">>
    >;
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  },
) {
  const setCommand = createEnvironmentRpcCommand(runtime, {
    label: "lead-push-set",
    tag: LEAD_THREAD_WS_METHODS.leadPushSet,
  });
  const serversAtom = Atom.make((get): ReadonlyArray<LeadPushServer> =>
    [...get(input.serverConfigsAtom)].map(([environmentId, config]) => ({
      environmentId,
      label: config.environment.label,
      connected: get(input.connectionPhaseAtom(environmentId)) === "connected",
      sends: config.featureFlags?.leadPush === true,
    })),
  );
  /** Null until the stored setting is read. */
  const settingAtom = Atom.make<LeadPushSetting | null>(null).pipe(Atom.keepAlive);

  return {
    serversAtom,
    settingAtom,
    test: createEnvironmentRpcCommand(runtime, {
      label: "lead-push-test",
      tag: LEAD_THREAD_WS_METHODS.leadPushTest,
    }),
    send: setCommand,
    over: createEnvironmentRpcCommand(runtime, {
      label: "lead-notify-over",
      tag: LEAD_THREAD_WS_METHODS.leadNotifyOver,
    }),
  };
}

/** Keeps every server in step with the switches for as long as the app runs. */
export function startLeadPush(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly settingAtom: Atom.Writable<LeadPushSetting | null>;
  readonly serversAtom: Atom.Atom<ReadonlyArray<LeadPushServer>>;
  readonly load: () => Promise<string | null>;
  /** Reports its own failure. The setting then holds until the app closes. */
  readonly save: (setting: string) => Promise<void>;
  /** Whether the server took it. */
  readonly send: (environmentId: EnvironmentId, input: LeadPushSetInput) => Promise<boolean>;
}) {
  const { registry, settingAtom, serversAtom } = input;
  // What each server heard since it connected. It may have forgotten the phone while away.
  const told = new Map<EnvironmentId, string>();
  let disposed = false;
  let running = false;
  let again = false;
  let retry: Fiber.Fiber<void> | undefined;
  const cancelRetry = () => {
    if (retry !== undefined) Effect.runFork(Fiber.interrupt(retry));
    retry = undefined;
  };
  let saving = Promise.resolve();

  const change = (next: (setting: LeadPushSetting) => LeadPushSetting): Promise<void> => {
    const setting = next(registry.get(settingAtom) ?? OFF);
    registry.set(settingAtom, setting);
    saving = saving.then(() => input.save(encodeSetting(setting))).catch(() => {});
    return saving;
  };
  const changeServer = (
    environmentId: EnvironmentId,
    entry: LeadPushSetting["servers"][string] | null,
  ) =>
    change((setting) => {
      const { [environmentId]: _before, ...servers } = setting.servers;
      return {
        ...setting,
        servers: entry === null ? servers : { ...servers, [environmentId]: entry },
      };
    });

  /** False when the server did not take it. */
  const tell = async (server: LeadPushServer): Promise<boolean> => {
    const { environmentId, label } = server;
    for (;;) {
      const setting = registry.get(settingAtom);
      const next = setting === null ? null : nextInput(setting, server);
      if (setting === null || next === null || disposed) return true;
      const key = JSON.stringify(next);
      const known = setting.servers[environmentId];
      if (next.on && known?.confirmed === true && told.get(environmentId) === key) return true;
      const { token, includeQuestion } = next;
      const entry = { label, token, includeQuestion };
      if (next.on && (known?.confirmed !== true || known.includeQuestion !== includeQuestion)) {
        // Stored first, so that a lost answer or a closed app cannot leave a server on unseen.
        await changeServer(environmentId, { ...entry, confirmed: false });
      }
      if (!(await input.send(environmentId, next))) return false;
      told.set(environmentId, key);
      await changeServer(environmentId, next.on ? { ...entry, confirmed: true } : null);
    }
  };

  const sync = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    cancelRetry();
    let failed = false;
    do {
      again = false;
      failed = false;
      const servers = registry.get(serversAtom).filter(({ connected }) => connected);
      for (const environmentId of told.keys()) {
        if (!servers.some((server) => server.environmentId === environmentId)) {
          told.delete(environmentId);
        }
      }
      const taken = await Promise.all(servers.map(tell));
      failed = taken.includes(false);
    } while (again && !disposed);
    running = false;
    if (failed && !disposed) {
      retry = Effect.runFork(
        Effect.sleep("30 seconds").pipe(
          Effect.andThen(
            Effect.sync(() => {
              retry = undefined;
              void sync();
            }),
          ),
        ),
      );
    }
  };

  const unsubscribe = registry.subscribe(serversAtom, () => void sync());
  const loaded = input
    .load()
    .catch(() => null)
    .then((stored) => {
      if (registry.get(settingAtom) === null) {
        registry.set(
          settingAtom,
          stored === null ? OFF : Option.getOrElse(decodeSetting(stored), () => OFF),
        );
      }
      return sync();
    });

  return {
    loaded,
    update: async (
      changes: Partial<Pick<LeadPushSetting, "on" | "includeQuestion" | "token">>,
    ): Promise<void> => {
      await loaded;
      await change((setting) => ({ ...setting, ...changes }));
      await sync();
    },
    dispose: () => {
      disposed = true;
      cancelRetry();
      unsubscribe();
    },
  };
}

/** A notification the phone still shows. `data` is what the server sent along. */
export interface PresentedNotice {
  readonly identifier: string;
  readonly data: unknown;
}

const NoticeData = Schema.Struct({
  leadNotify: Schema.Struct({ id: Schema.String, environmentId: EnvironmentId }),
});
const decodeNoticeData = Schema.decodeUnknownOption(NoticeData);

/**
 * Takes off the phone what its server says is over. Asks nobody while no notification of a lead is
 * on the phone, and leaves one whose server cannot be reached.
 */
export async function clearHandledNotices(input: {
  readonly presented: () => Promise<ReadonlyArray<PresentedNotice>>;
  readonly dismiss: (identifier: string) => Promise<void>;
  readonly isConnected: (environmentId: EnvironmentId) => boolean;
  /** Null when the server did not answer. */
  readonly over: (
    environmentId: EnvironmentId,
    ids: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<string> | null>;
}): Promise<void> {
  const notices = (await input.presented()).flatMap(({ identifier, data }) => {
    const decoded = Option.getOrNull(decodeNoticeData(data));
    return decoded === null ? [] : [{ identifier, ...decoded.leadNotify }];
  });
  const byServer = Map.groupBy(notices, ({ environmentId }) => environmentId);
  await Promise.all(
    [...byServer].map(async ([environmentId, theirs]) => {
      if (!input.isConnected(environmentId)) return;
      const over = await input.over(environmentId, [...new Set(theirs.map(({ id }) => id))]);
      for (const { id, identifier } of theirs) {
        if (over?.includes(id) === true) await input.dismiss(identifier);
      }
    }),
  );
}

/**
 * Where a phone can reach a server without a connection of the app: the address in use first, then
 * the saved ones. An answer may go to all of them, because the server takes it once.
 */
export function answerAddresses(
  inUse: string | null,
  entry: Pick<ConnectionCatalogEntry, "profile" | "alternateRoutes"> | undefined,
): ReadonlyArray<string> {
  const saved = [entry?.profile, ...(entry?.alternateRoutes ?? []).map(({ profile }) => profile)];
  const addresses = [
    inUse,
    ...saved.map((profile) => {
      const known = profile === undefined ? null : Option.getOrNull(profile);
      return known?._tag === "BearerConnectionProfile" ? known.httpBaseUrl : null;
    }),
  ];
  return [...new Set(addresses.filter((address) => address !== null))].slice(0, MAX_ADDRESSES);
}
