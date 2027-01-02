/**
 * Fork: when a phone was last used. Upstream only knows the clients on screen by now, and a phone
 * leaves the screen with every look away from it, so it needs remembering from here on.
 */
import type { ClientActivityReportInput } from "@t3tools/contracts/background";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type * as BackgroundPolicy from "./BackgroundPolicy.ts";

export class PhoneUse extends Context.Service<
  PhoneUse,
  {
    /** In epoch milliseconds, and `-Infinity` when none was used since the server started. */
    readonly lastAt: Effect.Effect<number>;
    /** Likewise, but only for someone who picked it up: one that lies there on screen did not. */
    readonly openedAt: Effect.Effect<number>;
    /** For use that no app on screen reports, such as an answer on a notification. */
    readonly note: Effect.Effect<void>;
  }
>()("t3/background/phoneUseFork/PhoneUse") {}

/** As long as the longest lease. A phone that was silent for longer left the screen unnoticed. */
const ON_SCREEN_MS = 120_000;

const isOnScreen = ({ visible, focused }: ClientActivityReportInput) => visible && focused;
const connectionOf = (sessionId: string, rpcClientId: number) => `${sessionId}:${rpcClientId}`;

export const withPhoneUse = (base: BackgroundPolicy.BackgroundPolicy["Service"]) => {
  let lastAt = Number.NEGATIVE_INFINITY;
  /** The phones on screen, and when each last said so. */
  const onScreen = new Map<string, number>();
  let openedAt = Number.NEGATIVE_INFINITY;
  /** The same by app, because a new connection does not mean that somebody opened it. */
  const openApps = new Map<string, number>();
  const note = Effect.map(Clock.currentTimeMillis, (now) => void (lastAt = now));
  const phoneUse: PhoneUse["Service"] = {
    lastAt: Effect.sync(() => lastAt),
    openedAt: Effect.sync(() => openedAt),
    note: Effect.map(Clock.currentTimeMillis, (now) => void (lastAt = openedAt = now)),
  };
  const policy: BackgroundPolicy.BackgroundPolicy["Service"] = {
    ...base,
    reportClientActivity: (sessionId, rpcClientId, input) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        if (input.clientKind !== "mobile") return Effect.void;
        const phone = connectionOf(sessionId, rpcClientId);
        // An app that only wakes up in the background was not used.
        const saidAt = onScreen.get(phone);
        onScreen.delete(phone);
        if (isOnScreen(input)) onScreen.set(phone, now);
        const openSince = openApps.get(input.clientId);
        openApps.delete(input.clientId);
        if (isOnScreen(input)) {
          openApps.set(input.clientId, now);
          if (openSince === undefined || now - openSince > ON_SCREEN_MS) openedAt = now;
        }
        const wasOnScreen = saidAt !== undefined && now - saidAt <= ON_SCREEN_MS;
        return wasOnScreen || isOnScreen(input) ? note : Effect.void;
      }).pipe(Effect.andThen(base.reportClientActivity(sessionId, rpcClientId, input))),
    removeRpcClient: (sessionId, rpcClientId) =>
      Effect.sync(() => void onScreen.delete(connectionOf(sessionId, rpcClientId))).pipe(
        Effect.andThen(base.removeRpcClient(sessionId, rpcClientId)),
      ),
  };
  return { policy, phoneUse };
};
