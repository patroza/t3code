/** Fork: this computer's notifications for what waits under a lead, shown by its system. */
import {
  createLeadNotify,
  type LeadNotice,
  type LeadNotifyScreen,
} from "@t3tools/client-runtime/state/lead-notify";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { isLeadThread, ledByTagOf } from "@t3tools/shared/leadThreads";
import type { AnyRouter } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { openNeedsYou } from "../components/lead/NeedsYou";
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

const open = new Map<string, Notification>();
const forget = (id: string) => {
  open.get(id)?.close();
  open.delete(id);
};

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

function display(id: string, title: string, body: string, onClick: () => void): Promise<boolean> {
  return new Promise((resolve) => {
    const notification = new Notification(title, {
      body,
      tag: id,
      // Windows drops clicks after a toast moves into Notification Center.
      requireInteraction: isWindowsPlatform(navigator.platform),
    });
    open.set(id, notification);
    const settle = (shown: boolean) => {
      clearTimeout(timer);
      // Shown any later, it would be on the phone as well.
      if (!shown) forget(id);
      resolve(shown);
    };
    const timer = setTimeout(() => settle(false), SHOWS_WITHIN_MS);
    notification.addEventListener("show", () => settle(true));
    notification.addEventListener("error", () => settle(false));
    notification.addEventListener("click", () => {
      forget(id);
      onClick();
    });
  });
}

const screen: LeadNotifyScreen = {
  idleMs: () => Date.now() - usedAt,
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
  show: async ({ id, lead, leadCount, question, asked }) => {
    const m = await getMessages();
    const body =
      question ??
      (leadCount > 1
        ? m(msg`${{ count: leadCount }} leads need you`)
        : lead?.title
          ? m(msg("Needs you"))
          : m(msg("A lead needs you")));
    return display(id, lead?.title ?? "T3 Code", body, () => openLead({ lead, asked }));
  },
  close: forget,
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
  return display(randomUUID(), "T3 Code", m(msg("This is a test notification.")), () =>
    window.focus(),
  ).catch(() => false);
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
  for (const input of INPUTS) target.addEventListener(input, noteUse, { passive: true });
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
  // The user may change it in the browser at any time.
  window.addEventListener("focus", () => appAtomRegistry.set(permissionAtom, readPermission()));
  leadNotify.start(appAtomRegistry);
}
