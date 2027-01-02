/** Fork: when the user last used T3 on this computer, and the computer itself. */
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readLocal, writeLocal } from "./localMemoryFork";

const ONLY_APP_USE_KEY = "t3code.lead-notify.only-app-use";
/** For a shared computer: what happens on it outside T3 is no use of it. */
export const onlyAppUseAtom = Atom.make(readLocal(ONLY_APP_USE_KEY) === "on").pipe(Atom.keepAlive);
export const setOnlyAppUse = (on: boolean) => {
  writeLocal(ONLY_APP_USE_KEY, on ? "on" : "off");
  appAtomRegistry.set(onlyAppUseAtom, on);
};

// Wall-clock time, because the page's own clock may stand still while the computer sleeps.
let usedAt = Date.now();
/** Not when the mouse only crosses the window, and not from the start: opening it is no use. */
let appUsedAt = 0;

export const noteAppUse = () => {
  usedAt = Date.now();
  appUsedAt = usedAt;
};
export const appIdleMs = () => Date.now() - appUsedAt;
/** Since the last use of the computer, as far as it counts. A browser knows only its own page. */
export const computerIdleMs = async (): Promise<number> => {
  const systemIdleMs = await window.desktopBridge?.getSystemIdleMs?.().catch(() => null);
  const idleMs =
    typeof systemIdleMs === "number" && Number.isFinite(systemIdleMs)
      ? systemIdleMs
      : Date.now() - usedAt;
  // The longer one, because a computer that was just locked says so with a long idle time.
  return appAtomRegistry.get(onlyAppUseAtom) ? Math.max(idleMs, appIdleMs()) : idleMs;
};

/** The page also sends some itself, such as for each press in the built-in browser, even an agent's. */
const noteInput = ({ isTrusted }: Event) => {
  if (isTrusted) noteAppUse();
};
let pointerAt = "";
/** Content that moves under a resting mouse may look like a move, on a computer nobody uses. */
const notePointer = ({ isTrusted, screenX, screenY }: PointerEvent) => {
  if (!isTrusted) return;
  const at = `${screenX},${screenY}`;
  if (at !== pointerAt) usedAt = Date.now();
  pointerAt = at;
};

export const followInput = (target: Window) => {
  // The terminal, the composer and others stop what they handle, so this has to come before them.
  const options = { capture: true, passive: true };
  for (const input of ["pointerdown", "keydown", "wheel", "touchstart"] as const) {
    target.addEventListener(input, noteInput, options);
  }
  target.addEventListener("pointermove", notePointer, options);
};
