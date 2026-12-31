/** Fork: when the user last used T3 on this computer, as its own windows see it. */

// Wall-clock time, because the page's own clock may stand still while the computer sleeps.
let usedAt = Date.now();
/** Not when the mouse only crosses the window, and not from the start: opening it is no use. */
let appUsedAt = 0;

export const noteAppUse = () => {
  usedAt = Date.now();
  appUsedAt = usedAt;
};
/** Since any input in the page, also a mouse that only moves. */
export const pageIdleMs = () => Date.now() - usedAt;
export const appIdleMs = () => Date.now() - appUsedAt;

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
