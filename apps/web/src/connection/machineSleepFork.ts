/** Fork: when this machine was asleep, which no event tells in every browser. */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

const CHECK_EVERY_MS = 5_000;
/** A hidden tab runs its timers once a minute, so only a longer gap says that it slept. */
const SLEPT_MS = { visible: 15_000, hidden: 90_000 };
/** Counts how often this machine was asleep. */
export const machineReturnsAtom = Atom.make((get) => {
  let returns = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const gap = Date.now() - last;
    last += gap;
    if (gap > SLEPT_MS[document.visibilityState]) get.setSelf((returns += 1));
  }, CHECK_EVERY_MS);
  get.addFinalizer(() => clearInterval(timer));
  return returns;
}).pipe(Atom.keepAlive);

/**
 * Asks each connection for an answer after a sleep. What waits for the server's word shows once it
 * is there, and a page that stayed in view sends no other signal.
 */
export const machineReturns = Stream.callback<"application-active-probe">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      appAtomRegistry.subscribe(machineReturnsAtom, () => {
        Queue.offerUnsafe(queue, "application-active-probe");
      }),
    ),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);
