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
    /** For use that no app on screen reports, such as an answer on a notification. */
    readonly note: Effect.Effect<void>;
  }
>()("t3/background/phoneUseFork/PhoneUse") {}

const isOnScreen = ({ visible, focused }: ClientActivityReportInput) => visible && focused;
const connectionOf = (sessionId: string, rpcClientId: number) => `${sessionId}:${rpcClientId}`;

export const withPhoneUse = (base: BackgroundPolicy.BackgroundPolicy["Service"]) => {
  let lastAt = Number.NEGATIVE_INFINITY;
  const onScreen = new Set<string>();
  const note = Effect.map(Clock.currentTimeMillis, (now) => void (lastAt = now));
  const phoneUse: PhoneUse["Service"] = { lastAt: Effect.sync(() => lastAt), note };
  const policy: BackgroundPolicy.BackgroundPolicy["Service"] = {
    ...base,
    reportClientActivity: (sessionId, rpcClientId, input) =>
      Effect.suspend(() => {
        if (input.clientKind !== "mobile") return Effect.void;
        const phone = connectionOf(sessionId, rpcClientId);
        // An app that only wakes up in the background was not used.
        const wasOnScreen = onScreen.delete(phone);
        if (isOnScreen(input)) onScreen.add(phone);
        return wasOnScreen || isOnScreen(input) ? note : Effect.void;
      }).pipe(Effect.andThen(base.reportClientActivity(sessionId, rpcClientId, input))),
    removeRpcClient: (sessionId, rpcClientId) =>
      Effect.sync(() => void onScreen.delete(connectionOf(sessionId, rpcClientId))).pipe(
        Effect.andThen(base.removeRpcClient(sessionId, rpcClientId)),
      ),
  };
  return { policy, phoneUse };
};
