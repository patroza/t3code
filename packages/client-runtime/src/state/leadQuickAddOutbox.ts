/**
 * Fork: messages to a lead that wait on this device until its server can be reached. Only for a
 * client whose own outbox does not take messages to existing threads (apps/mobile-nitro).
 */
import type { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";

import { threadKey } from "./entities.ts";
import { threadOutboxRetryDelayMs } from "./threadOutbox.ts";

export interface WaitingMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  /** The server answers a repeated command id with the first outcome, so a retry never doubles. */
  readonly commandId: CommandId;
  /** It left at least once, so the server may have it. */
  readonly attempted?: boolean | undefined;
}

export type SendOutcome =
  | { readonly _tag: "Sent" }
  | { readonly _tag: "Retry" }
  | { readonly _tag: "Refused"; readonly reason: string };

export function createLeadQuickAddOutbox<Message extends WaitingMessage>(deps: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** Rejects when the saved messages cannot be read, so they are never overwritten unread. */
  readonly load: () => Promise<ReadonlyArray<Message>>;
  readonly save: (messages: ReadonlyArray<Message>) => Promise<void>;
  readonly readyAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly send: (message: Message, signal: AbortSignal) => Promise<SendOutcome>;
  /** Gives a message the server refused back to the user. */
  readonly refused: (message: Message, reason: string) => unknown;
  /** Frees what a message that is gone for good kept on this device. */
  readonly discard: (message: Message) => void;
  /** Messages of one lane go out one after the other. By default that is their thread. */
  readonly lane?: (message: Message) => string;
}) {
  const { registry } = deps;
  const waitingAtom = Atom.make<ReadonlyArray<Message>>([]).pipe(Atom.keepAlive);
  const restingAtom = Atom.make<ReadonlySet<MessageId>>(new Set<MessageId>()).pipe(Atom.keepAlive);
  const lane = deps.lane ?? threadKey;
  // The oldest message of each lane whose machine is ready; the ones behind it wait their turn.
  const dueAtom = Atom.make((get) => {
    const resting = get(restingAtom);
    const heads = new Map<string, Message>();
    for (const message of get(waitingAtom)) {
      const key = lane(message);
      if (!heads.has(key)) heads.set(key, message);
    }
    return [...heads.values()].filter(
      (message) => !resting.has(message.messageId) && get(deps.readyAtom(message.environmentId)),
    );
  });

  const sending = new Map<MessageId, AbortController>();
  const attempts = new Map<MessageId, number>();
  let writes: Promise<unknown> = Promise.resolve();
  let started: Promise<void> | undefined;

  const serialized = <A>(work: () => Promise<A>): Promise<A> => {
    const result = writes.then(work);
    writes = result.catch(() => undefined);
    return result;
  };
  const without = (messageId: MessageId) =>
    registry.get(waitingAtom).filter((message) => message.messageId !== messageId);

  // A delivered message leaves even when the save fails: after a restart the server knows its id.
  const settle = (messageId: MessageId) =>
    serialized(async () => {
      attempts.delete(messageId);
      const next = without(messageId);
      registry.set(waitingAtom, next);
      await deps.save(next).catch(() => undefined);
    });

  const rest = (messageId: MessageId) => {
    const attempt = (attempts.get(messageId) ?? 0) + 1;
    attempts.set(messageId, attempt);
    registry.set(restingAtom, new Set([...registry.get(restingAtom), messageId]));
    // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback nitro runs outside an Effect runtime
    setTimeout(() => {
      const resting = new Set(registry.get(restingAtom));
      resting.delete(messageId);
      registry.set(restingAtom, resting);
    }, threadOutboxRetryDelayMs(attempt));
  };

  const deliver = async (message: Message) => {
    const { messageId } = message;
    const controller = new AbortController();
    sending.set(messageId, controller);
    if (!message.attempted) {
      await serialized(async () => {
        const next = registry
          .get(waitingAtom)
          .map((entry) => (entry.messageId === messageId ? { ...entry, attempted: true } : entry));
        registry.set(waitingAtom, next);
        await deps.save(next).catch(() => undefined);
      });
    }
    const outcome = await deps
      .send(message, controller.signal)
      .catch((): SendOutcome => ({ _tag: "Retry" }));
    if (!controller.signal.aborted) {
      if (outcome._tag === "Retry") rest(messageId);
      else {
        if (outcome._tag === "Refused") await deps.refused(message, outcome.reason);
        else deps.discard(message);
        await settle(messageId);
      }
    }
    sending.delete(messageId);
    // One that was cut off to be sent anew is still due.
    if (controller.signal.aborted) drain(registry.get(dueAtom));
  };

  const drain = (due: ReadonlyArray<Message>) => {
    for (const message of due) {
      if (!sending.has(message.messageId)) void deliver(message);
    }
  };

  /** Reads what still waits and sends what can go. A failed read is tried again by the next call. */
  const start = (): Promise<void> => {
    started ??= deps.load().then(
      (saved) => {
        registry.set(waitingAtom, saved);
        registry.subscribe(dueAtom, drain, { immediate: true });
      },
      (error: unknown) => {
        started = undefined;
        throw error;
      },
    );
    return started;
  };

  return {
    waitingAtom,
    start,
    /** Resolves once the message is on disk. Rejects when it is not, so the caller keeps it. */
    add: async (message: Message) => {
      await start();
      await serialized(async () => {
        const next = [...registry.get(waitingAtom), message];
        await deps.save(next);
        registry.set(waitingAtom, next);
      });
    },
    /** Takes a message out again. False once it has left, so it may already have arrived. */
    takeBack: (messageId: MessageId) =>
      serialized(async () => {
        const waiting = registry.get(waitingAtom);
        const message = waiting.find((entry) => entry.messageId === messageId);
        if (message === undefined || message.attempted || sending.has(messageId)) return false;
        // Out of the queue before the save, so it cannot leave while that runs.
        registry.set(waitingAtom, without(messageId));
        try {
          await deps.save(registry.get(waitingAtom));
        } catch (error) {
          registry.set(waitingAtom, waiting);
          throw error;
        }
        return true;
      }),
    /** Sends it now, whatever it waits for. The same command, so it never counts twice. */
    sendNow: (messageId: MessageId): void => {
      attempts.delete(messageId);
      sending.get(messageId)?.abort();
      const resting = new Set(registry.get(restingAtom));
      if (resting.delete(messageId)) registry.set(restingAtom, resting);
    },
    /** Gives up on a message, also while it is on its way. */
    drop: (messageId: MessageId): Promise<void> => {
      sending.get(messageId)?.abort();
      return settle(messageId);
    },
    /** Saves again, for a caller that keeps more than what waits. */
    resave: () => serialized(() => deps.save(registry.get(waitingAtom))),
    /** Drops the messages of a machine that was removed from this device. */
    forget: async (environmentId: EnvironmentId) => {
      await start();
      await serialized(async () => {
        const waiting = registry.get(waitingAtom);
        const gone = waiting.filter((message) => message.environmentId === environmentId);
        if (gone.length === 0) return;
        const next = waiting.filter((message) => message.environmentId !== environmentId);
        for (const message of gone) sending.get(message.messageId)?.abort();
        registry.set(waitingAtom, next);
        await deps.save(next).catch(() => undefined);
        for (const message of gone) deps.discard(message);
      });
    },
  };
}
