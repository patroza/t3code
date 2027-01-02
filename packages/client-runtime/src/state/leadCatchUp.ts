/** Fork: "Catch me up" on a lead thread. The server records the absence; see LeadThreadCatchUpFork.ts. */
import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2Command,
  OrchestrationV2CreationSource,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  awaySinceOf,
  awayTag,
  breakOf,
  caughtUpAtOf,
  catchUpMessageId,
  catchUpStartOf,
} from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import { parseThreadKey, threadKey } from "./entities.ts";

const authoredAt = (lead: OrchestrationV2ThreadShell): number =>
  lead.latestUserAuthoredMessageAt == null
    ? 0
    : DateTime.toEpochMillis(lead.latestUserAuthoredMessageAt);

/** The offer stays this long after the user came back, whatever they do in the lead meanwhile. */
const OFFER_MS = 4 * 60 * 60_000;

export interface CatchUpOffer {
  readonly sinceMs: number;
  /** How long the user was away, or null from a server that does not record it. */
  readonly awayMs: number | null;
}

type Offer = CatchUpOffer & { readonly untilMs: number | null };

const offerOf = (lead: OrchestrationV2ThreadShell): Offer | null => {
  const sinceMs = awaySinceOf(lead);
  if (sinceMs === null) return null;
  const last = breakOf(lead);
  if (last !== null) {
    return { sinceMs, awayMs: last.backMs - last.leftMs, untilMs: last.backMs + OFFER_MS };
  }
  // On an older server writing to the lead settles it.
  return authoredAt(lead) <= sinceMs ? { sinceMs, awayMs: null, untilMs: null } : null;
};

const HOUR_MS = 3_600_000;

export const catchUpOfferLabel = (
  { sinceMs, awayMs }: CatchUpOffer,
  // oxlint-disable-next-line effecttsgo/global-date -- a label for the viewer's own clock, outside an Effect
  nowMs: number = Date.now(),
): string | Msg => {
  const hours = Math.max(0, Math.floor((awayMs ?? nowMs - sinceMs) / HOUR_MS));
  const days = Math.floor(hours / 24);
  if (awayMs !== null) {
    return hours < 24
      ? msg`You were away for ${{ count: hours }}h`
      : msg`You were away for ${{ count: days }}d`;
  }
  return hours < 24
    ? msg`You were last here ${{ count: hours }}h ago`
    : msg`You were last here ${{ count: days }}d ago`;
};

export function createLeadCatchUp<Result extends AsyncResult.AsyncResult<unknown, unknown>>(input: {
  readonly isLeadAtom: (key: string) => Atom.Atom<boolean>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly dispatch: (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    command: OrchestrationV2Command,
  ) => Promise<Result>;
}) {
  const leadShell = (get: <A>(atom: Atom.Atom<A>) => A, key: string) => {
    const ref = parseThreadKey(key);
    if (!get(input.isLeadAtom(key))) return undefined;
    return get(input.snapshotAtom(ref.environmentId))?.threads.find(
      (thread) => thread.id === ref.threadId,
    );
  };

  /** The summary the lead would get now. Tapping twice, here or on another device, names one. */
  const messageIdOf = (lead: OrchestrationV2ThreadShell): string => {
    // An older server counts from the time in the id, a newer one from its own tags.
    const since =
      breakOf(lead) === null && caughtUpAtOf(lead) === null
        ? (offerOf(lead)?.sinceMs ?? (authoredAt(lead) || DateTime.toEpochMillis(lead.createdAt)))
        : catchUpStartOf(lead)!;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return catchUpMessageId(lead.id, lead, since, zone);
  };

  // What this app is asking for or dismissed, until the server's answer shows in the lead. Apart,
  // because the menu still asks for what was dismissed.
  const handledFamily = Atom.family((_key: string) =>
    Atom.make<string | null>(null).pipe(Atom.keepAlive),
  );
  const dismissedFamily = Atom.family((_key: string) =>
    Atom.make<number | null>(null).pipe(Atom.keepAlive),
  );
  const failures = new Map<string, number>();

  const offerFamily = Atom.family((key: string) =>
    Atom.make((get): CatchUpOffer | null => {
      const lead = leadShell(get, key);
      const offer = lead === undefined ? null : offerOf(lead);
      if (lead === undefined || offer === null || messageIdOf(lead) === get(handledFamily(key))) {
        return null;
      }
      const { sinceMs, awayMs, untilMs } = offer;
      if (sinceMs === get(dismissedFamily(key))) return null;
      if (untilMs !== null) {
        // oxlint-disable-next-line effecttsgo/global-date -- the viewer's own clock, outside an Effect
        const left = untilMs - Date.now();
        if (left <= 0) return null;
        // oxlint-disable-next-line effecttsgo/global-timers -- an atom's own refresh, outside an Effect
        const timer = setTimeout(() => get.refreshSelf(), left);
        get.addFinalizer(() => clearTimeout(timer));
      }
      return { sinceMs, awayMs };
    }),
  );

  /** Runs `send` once per summary; a failed one can be tried again. */
  const once = async (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    messageId: string,
    send: () => Promise<Result>,
  ): Promise<Result | null> => {
    const handled = handledFamily(key);
    if (registry.get(handled) === messageId) return null;
    registry.set(handled, messageId);
    const result = await send();
    if (result._tag === "Failure" && registry.get(handled) === messageId) {
      registry.set(handled, null);
    }
    return result;
  };

  /** Asks the lead for a summary, behind whatever it is doing. Null when that was already asked. */
  const catchUp = async (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    message: { readonly text: string; readonly creationSource: OrchestrationV2CreationSource },
  ): Promise<Result | null> => {
    const key = threadKey(ref);
    const lead = leadShell((atom) => registry.get(atom), key);
    if (lead === undefined) return null;
    const messageId = messageIdOf(lead);
    const result = await once(registry, key, messageId, () => {
      // The server answers a repeated command id with the first outcome, also between devices.
      const failed = failures.get(messageId) ?? 0;
      return input.dispatch(registry, ref.environmentId, {
        type: "message.dispatch",
        commandId: CommandId.make(failed === 0 ? messageId : `${messageId}:${failed}`),
        createdBy: "user",
        creationSource: message.creationSource,
        threadId: ref.threadId,
        messageId: MessageId.make(messageId),
        text: message.text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    });
    if (result?._tag === "Failure") failures.set(messageId, (failures.get(messageId) ?? 0) + 1);
    return result;
  };

  /** Takes the offer away on every device. */
  const dismissCatchUp = async (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    newId: () => string,
  ): Promise<Result | null> => {
    const key = threadKey(ref);
    const offer = registry.get(offerFamily(key));
    if (offer === null) return null;
    const dismissed = dismissedFamily(key);
    registry.set(dismissed, offer.sinceMs);
    const result = await input.dispatch(registry, ref.environmentId, {
      type: "thread.tag.set",
      commandId: CommandId.make(newId()),
      threadId: ref.threadId,
      tag: awayTag(offer.sinceMs),
      tagged: false,
    });
    if (result._tag === "Failure") registry.set(dismissed, null);
    return result;
  };

  return {
    /** While a catch-up is on offer above the composer. */
    catchUpOfferAtom: (ref: ScopedThreadRef) => offerFamily(threadKey(ref)),
    catchUp,
    dismissCatchUp,
  };
}
