/** Fork: "Catch me up" on a lead thread. The server records the absence; see LeadThreadCatchUpFork.ts. */
import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2Command,
  OrchestrationV2CreationSource,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { awaySinceOf, awayTag, catchUpMessageId } from "@t3tools/shared/leadThreads";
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

/** When the user was last here, while that still matters: writing to the lead settles it. */
export const pendingAwaySince = (lead: OrchestrationV2ThreadShell): number | null => {
  const since = awaySinceOf(lead);
  return since !== null && authoredAt(lead) <= since ? since : null;
};

// oxlint-disable-next-line effecttsgo/global-date -- a label for the viewer's own clock, outside an Effect
export const lastHereAgo = (sinceMs: number, nowMs: number = Date.now()): string | Msg => {
  const hours = Math.max(0, Math.floor((nowMs - sinceMs) / 3_600_000));
  return hours < 24
    ? msg`You were last here ${{ count: hours }}h ago`
    : msg`You were last here ${{ count: Math.floor(hours / 24) }}d ago`;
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

  // The moment this app is asking about or dismissed, until the server's answer shows in the lead.
  const handledFamily = Atom.family((_key: string) =>
    Atom.make<number | null>(null).pipe(Atom.keepAlive),
  );
  const failures = new Map<string, number>();

  const awaySinceFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const lead = leadShell(get, key);
      const since = lead === undefined ? null : pendingAwaySince(lead);
      return since === get(handledFamily(key)) ? null : since;
    }),
  );

  /** Runs `send` once per moment; a failed one can be tried again. */
  const once = async (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    since: number,
    send: () => Promise<Result>,
  ): Promise<Result | null> => {
    const handled = handledFamily(key);
    if (registry.get(handled) === since) return null;
    registry.set(handled, since);
    const result = await send();
    if (result._tag === "Failure" && registry.get(handled) === since) registry.set(handled, null);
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
    // Without an absence, what the user wrote last is the last moment they surely were here.
    const since =
      pendingAwaySince(lead) ?? (authoredAt(lead) || DateTime.toEpochMillis(lead.createdAt));
    const messageId = catchUpMessageId(ref.threadId, since);
    const result = await once(registry, key, since, () => {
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
    const since = registry.get(awaySinceFamily(key));
    if (since === null) return null;
    return once(registry, key, since, () =>
      input.dispatch(registry, ref.environmentId, {
        type: "thread.tag.set",
        commandId: CommandId.make(newId()),
        threadId: ref.threadId,
        tag: awayTag(since),
        tagged: false,
      }),
    );
  };

  return {
    /** When the user was last at this lead, while a catch-up is on offer. */
    awaySinceAtom: (ref: ScopedThreadRef) => awaySinceFamily(threadKey(ref)),
    catchUp,
    dismissCatchUp,
  };
}
