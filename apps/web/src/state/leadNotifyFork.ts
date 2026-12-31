/** Fork: this computer's notifications for what waits under a lead, shown by its system. */
import {
  createLeadNotify,
  type LeadNotice,
  type LeadNotifyScreen,
} from "@t3tools/client-runtime/state/lead-notify";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { isLeadThread, ledByTagOf } from "@t3tools/shared/leadThreads";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { openNeedsYou } from "../components/lead/needsYouOpening";
import { openAtQuestion } from "../components/lead/QuestionPlace";
import { connectionAtomRuntime } from "../connection/runtime";
import { isElectron } from "../env";
import { isWindowsPlatform, randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  isThreadPopoutFocused,
  revealThreadPopout,
  useThreadPopoutStore,
} from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { leadThreads } from "./leadThreads";
import { environmentPresentations } from "./presentation";

const SETTING_KEY = "t3code.lead-notify.v1";
const DEVICE_KEY = "t3code.lead-notify.device";
const SEEN_KEY = "t3code.lead-notify.seen";
const MAX_SEEN = 50;
/** Shorter than the server waits for the answer. */
const SHOWS_WITHIN_MS = 3_000;

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A browser that blocks storage forgets it with the page.
  }
};

let deviceId: string | null = null;
const readDeviceId = (): string => {
  deviceId ??= read(DEVICE_KEY) ?? randomUUID();
  write(DEVICE_KEY, deviceId);
  return deviceId;
};

const readPermission = () =>
  typeof Notification === "undefined" ? "denied" : Notification.permission;
const permissionAtom = Atom.make(readPermission()).pipe(Atom.keepAlive);

/** The desktop app needs no permission from the user first, so there it starts switched on. */
export const leadNotifyOnAtom = Atom.make(
  read(SETTING_KEY) === null ? isElectron : read(SETTING_KEY) === "on",
).pipe(Atom.keepAlive);
const enabledAtom = Atom.make((get) => get(leadNotifyOnAtom) && get(permissionAtom) === "granted");

/** Whether it is on now: a browser may refuse. */
export async function setLeadNotifyOn(on: boolean): Promise<boolean> {
  if (on) {
    const supported = typeof Notification !== "undefined" && window.isSecureContext;
    const permission = supported
      ? await Notification.requestPermission().catch(() => "denied" as const)
      : "denied";
    appAtomRegistry.set(permissionAtom, permission);
    if (permission !== "granted") return false;
  }
  write(SETTING_KEY, on ? "on" : "off");
  appAtomRegistry.set(leadNotifyOnAtom, on);
  return on;
}

let router: AnyRouter | null = null;
// Wall-clock time, because the page's own clock may stand still while the computer sleeps.
let usedAt = Date.now();
const noteUse = () => {
  usedAt = Date.now();
};
/** Not when the mouse only crosses the window, and not from the start: opening it is no use. */
let appUsedAt = 0;
const noteAppUse = () => {
  noteUse();
  appUsedAt = Date.now();
};

/** On this computer's screen or in its notification centre. */
const open = new Map<
  string,
  { readonly notification: Notification; readonly from: EnvironmentId }
>();
const forget = (id: string) => {
  const shown = open.get(id);
  open.delete(id);
  shown?.notification.close();
};

/** Clicked, dismissed, or replaced by the card. Kept, so that a new page does not bring it up. */
const SeenIds = Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, EnvironmentId])));
const decodeSeen = Schema.decodeUnknownOption(SeenIds);
const encodeSeen = Schema.encodeSync(SeenIds);
const readSeen = () => Option.getOrElse(decodeSeen(read(SEEN_KEY)), () => []);
const noteSeen = (id: string, from: EnvironmentId) => {
  const others = readSeen().filter(([one]) => one !== id);
  write(SEEN_KEY, encodeSeen([...others, [id, from] as const].slice(-MAX_SEEN)));
};
let shownCount = 0;

function openLead({ lead, asked }: Pick<LeadNotice, "lead" | "asked">): void {
  const place = appAtomRegistry.get(leadThreads.onlyPlaceAtom(lead, asked));
  if (place !== null && router !== null) {
    window.focus();
    void window.desktopBridge?.revealWindow().catch(() => undefined);
    openAtQuestion(router, { ...place, at: Date.now() });
    return;
  }
  if (lead !== null && revealThreadPopout(lead)) return;
  window.focus();
  void window.desktopBridge?.revealWindow().catch(() => undefined);
  if (lead === null) openNeedsYou();
  else {
    void router?.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(lead),
    });
  }
}

function display(input: {
  readonly id: string;
  readonly from: EnvironmentId | null;
  readonly title: string;
  readonly body: string;
  readonly quiet?: boolean | undefined;
  readonly onClick: () => void;
}): Promise<boolean> {
  const { id, from, title, body, quiet = false, onClick } = input;
  return new Promise((resolve) => {
    forget(id);
    const notification = new Notification(title, {
      body,
      // Closing the one before must not take this one along, so each has a tag of its own.
      tag: `${id}-${(shownCount += 1)}`,
      silent: quiet,
      // Windows drops clicks after a toast moves into Notification Center.
      requireInteraction: isWindowsPlatform(navigator.platform),
    });
    if (from !== null) open.set(id, { notification, from });
    const settle = (shown: boolean) => {
      clearTimeout(timer);
      // Shown any later, it would be on the phone as well.
      if (!shown) {
        notification.close();
        if (open.get(id)?.notification === notification) open.delete(id);
      }
      resolve(shown);
    };
    const timer = setTimeout(() => settle(false), SHOWS_WITHIN_MS);
    notification.addEventListener("show", () => settle(true));
    notification.addEventListener("error", () => settle(false));
    // Some systems say this when it only moves to their notification centre, so it stays in `open`.
    notification.addEventListener("close", () => {
      if (open.get(id)?.notification === notification && from !== null) noteSeen(id, from);
    });
    notification.addEventListener("click", () => {
      if (from !== null) noteSeen(id, from);
      forget(id);
      onClick();
    });
  });
}

const screen: LeadNotifyScreen = {
  idleMs: async () => {
    const systemIdleMs = await window.desktopBridge?.getSystemIdleMs?.().catch(() => null);
    return typeof systemIdleMs === "number" && Number.isFinite(systemIdleMs)
      ? systemIdleMs
      : Date.now() - usedAt;
  },
  appIdleMs: () => Date.now() - appUsedAt,
  isLookingAt: (lead) => {
    if (isThreadPopoutFocused(lead)) return true;
    const params: { readonly environmentId?: string; readonly threadId?: string } =
      router?.state.matches.at(-1)?.params ?? {};
    return (
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      params.environmentId === lead.environmentId &&
      params.threadId === lead.threadId
    );
  },
  show: async ({ id, lead, leadCount, question, asked, quiet }, from) => {
    // The user put it away, so a correction only takes along what may be left of it.
    if (quiet && readSeen().some(([seen]) => seen === id)) {
      forget(id);
      return true;
    }
    const m = await getMessages();
    const body =
      question ??
      (leadCount > 1
        ? m(msg`${{ count: leadCount }} leads need you`)
        : lead?.title
          ? m(msg("Needs you"))
          : m(msg("A lead needs you")));
    return display({
      id,
      from,
      title: lead?.title ?? "T3 Code",
      body,
      quiet,
      onClick: () => openLead({ lead, asked }),
    });
  },
  close: forget,
  showing: (server) => [
    ...[...open].flatMap(([id, { from }]) => (from === server ? [id] : [])),
    ...readSeen().flatMap(([id, from]) => (from === server ? [id] : [])),
  ],
  seen: noteSeen,
};

export const leadNotify = createLeadNotify(connectionAtomRuntime, {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  enabledAtom,
  deviceId: readDeviceId,
  screen,
});

/** Whether the system displayed it. */
export async function testLeadNotify(): Promise<boolean> {
  const m = await getMessages();
  return display({
    id: randomUUID(),
    from: null,
    title: "T3 Code",
    body: m(msg("This is a test notification.")),
    onClick: () => window.focus(),
  }).catch(() => false);
}

/**
 * The thread notifications' hook: with these on, a lead's question is not theirs as well. The
 * server may even have sent it to the phone, because the user is there.
 */
export const isLeadNotified = (
  environmentId: EnvironmentId,
  thread: Pick<OrchestrationV2ThreadShell, "tags" | "lineage">,
  status: ThreadListStatus | null,
): boolean =>
  (status === "input" || status === "approval" || status === "action") &&
  (isLeadThread(thread) || ledByTagOf(thread) !== null) &&
  appAtomRegistry.get(enabledAtom) &&
  appAtomRegistry.get(leadNotify.sendersAtom).includes(environmentId);

const INPUTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
let pointerAt = "";
/** Content that moves under a resting mouse may look like a move, on a computer nobody uses. */
const notePointer = ({ screenX, screenY }: PointerEvent) => {
  const at = `${screenX},${screenY}`;
  if (at !== pointerAt) noteUse();
  pointerAt = at;
};
const followInput = (target: Window) => {
  for (const input of INPUTS) target.addEventListener(input, noteAppUse, { passive: true });
  target.addEventListener("pointermove", notePointer, { passive: true });
};

/** For the life of the page. */
export function startLeadNotify(appRouter: AnyRouter): void {
  router = appRouter;
  followInput(window);
  const followed = new WeakSet<Window>();
  useThreadPopoutStore.subscribe(({ popouts }) => {
    for (const { window: popout } of popouts) {
      if (followed.has(popout)) continue;
      followed.add(popout);
      followInput(popout);
    }
  });
  // The next page cannot close them. What still waits comes back quietly once it is connected.
  window.addEventListener("pagehide", () => {
    for (const id of open.keys()) forget(id);
  });
  // The user may change it in the browser at any time.
  window.addEventListener("focus", () => appAtomRegistry.set(permissionAtom, readPermission()));
  leadNotify.start(appAtomRegistry);
}
