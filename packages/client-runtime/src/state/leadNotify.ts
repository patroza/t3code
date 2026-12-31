/**
 * Fork: an app that shows the user's lead notifications in place of the phone. It stays connected
 * for them to every server that sends some, and says how long ago the user last used it when asked.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LEAD_THREAD_WS_METHODS,
  type LeadNotifyEvent,
  type LeadNotifyReply,
} from "@t3tools/contracts/leadThreadRpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { runStream } from "../rpc/client.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export type LeadNotice = Extract<LeadNotifyEvent, { type: "show" }>;

export interface LeadNotifyScreen {
  /** Since the last real input, on this computer or in any of its windows. */
  readonly idleMs: () => number | Promise<number>;
  /** Since the last click, key, touch or scroll in one of T3's own windows. */
  readonly appIdleMs: () => number;
  /** Whether the user has the lead in front of them, so that its card is enough. */
  readonly isLookingAt: (lead: NonNullable<LeadNotice["lead"]>) => boolean;
  /** Whether the system displayed it. When in doubt false, and the phone gets it. */
  readonly show: (notice: LeadNotice, from: EnvironmentId) => Promise<boolean>;
  /** What the user got to see here from this server, on screen or not. */
  readonly showing: (from: EnvironmentId) => ReadonlyArray<string>;
  /** The card did instead of a notification. */
  readonly seen: (id: string, from: EnvironmentId) => void;
  readonly close: (id: string) => void;
}

export async function answerLeadNotify(
  screen: LeadNotifyScreen,
  event: LeadNotifyEvent,
  from: EnvironmentId,
): Promise<LeadNotifyReply | null> {
  if (event.type === "close") {
    screen.close(event.id);
    return null;
  }
  let shown = false;
  if (event.type === "show") {
    if (event.lead !== null && screen.isLookingAt(event.lead)) {
      // What a correction takes the place of would stay otherwise.
      screen.close(event.id);
      screen.seen(event.id, from);
      shown = true;
    } else shown = await screen.show(event, from).catch(() => false);
  }
  return {
    id: event.id,
    idleMs: Math.max(0, Math.round(await screen.idleMs())),
    appIdleMs: Math.max(0, Math.round(screen.appIdleMs())),
    shown,
  };
}

export function createLeadNotify<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly serverConfigsAtom: Atom.Atom<
      ReadonlyMap<EnvironmentId, Pick<ServerConfig, "featureFlags">>
    >;
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
    /** Whether the user wants them here and the system allows them. */
    readonly enabledAtom: Atom.Atom<boolean>;
    readonly deviceId: () => string;
    readonly screen: LeadNotifyScreen;
  },
) {
  const reply = createEnvironmentRpcCommand(runtime, {
    label: "lead-notify-reply",
    tag: LEAD_THREAD_WS_METHODS.leadNotifyReply,
  });
  const sendersAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
    [...get(input.serverConfigsAtom)].flatMap(([environmentId, { featureFlags }]) =>
      featureFlags?.leadNotify === true &&
      get(input.connectionPhaseAtom(environmentId)) === "connected"
        ? [environmentId]
        : [],
    ),
  );
  const connectionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const environments = yield* EnvironmentRegistry;
          return yield* environments
            .runStream(
              environmentId,
              // Read anew for each connection.
              Stream.suspend(() =>
                runStream(LEAD_THREAD_WS_METHODS.leadNotifyConnect, {
                  deviceId: input.deviceId(),
                  showing: input.screen.showing(environmentId),
                }),
              ),
            )
            .pipe(
              Stream.runForEach((event) =>
                // Not in line: a slow system must not hold up the next question.
                Effect.promise(() => answerLeadNotify(input.screen, event, environmentId)).pipe(
                  Effect.flatMap((answer) =>
                    answer === null
                      ? Effect.void
                      : reply.run(get.registry, { environmentId, input: answer }),
                  ),
                  Effect.ignoreCause,
                  Effect.forkScoped,
                ),
              ),
              Effect.scoped,
              Effect.ignoreCause,
              Effect.andThen(Effect.sleep("5 seconds")),
              Effect.forever,
            );
        }),
      )
      .pipe(Atom.setIdleTTL(0)),
  );
  const connectionsAtom = Atom.make((get) => {
    if (!get(input.enabledAtom)) return;
    for (const environmentId of get(sendersAtom)) get(connectionAtom(environmentId));
  });
  return {
    /** The connected servers that send notifications. */
    sendersAtom,
    start: (registry: AtomRegistry.AtomRegistry) => registry.mount(connectionsAtom),
  };
}
