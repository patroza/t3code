/**
 * Fork: the connected apps that can show a system notification. They are asked when it matters, so
 * nothing is sent while no question waits, and one that vanished without a word does not answer.
 */
import type { LeadNotifyEvent, LeadNotifyReply } from "@t3tools/contracts/leadThreadRpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const ANSWER_WITHIN = "3 seconds";
/** Longer than the app itself waits for its system, so that both agree on whether it showed. */
const SHOW_WITHIN = "6 seconds";

interface Connection {
  readonly deviceId: string;
  readonly events: Queue.Queue<LeadNotifyEvent>;
}

export interface AnsweringDevice {
  readonly deviceId: string;
  readonly idleMs: number;
  readonly connection: Connection;
}

export type ShownLead = Pick<
  Extract<LeadNotifyEvent, { type: "show" }>,
  "lead" | "leadCount" | "question" | "asked"
>;

/** @public */
export const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const connections = new Set<Connection>();
  const waiting = new Map<string, Deferred.Deferred<LeadNotifyReply>>();

  /** An own id for each question to each app, so only the app that was asked can answer it. */
  const ask = Effect.fnUntraced(function* (
    connection: Connection,
    id: string,
    event: LeadNotifyEvent,
    within: typeof ANSWER_WITHIN | typeof SHOW_WITHIN,
  ) {
    const answer = yield* Deferred.make<LeadNotifyReply>();
    waiting.set(id, answer);
    yield* Queue.offer(connection.events, event);
    return yield* Deferred.await(answer).pipe(
      Effect.timeoutOption(within),
      Effect.map(Option.getOrNull),
      Effect.ensuring(Effect.sync(() => waiting.delete(id))),
    );
  });

  const showOn = (connection: Connection, id: string, shown: ShownLead, quiet: boolean) =>
    ask(
      connection,
      id,
      { type: "show", id, ...shown, ...(quiet ? { quiet } : {}) },
      SHOW_WITHIN,
    ).pipe(Effect.map((reply) => reply?.shown === true));

  const close = (id: string) =>
    Effect.forEach(connections, ({ events }) => Queue.offer(events, { type: "close", id }), {
      discard: true,
    });

  return {
    connect: (
      deviceId: string,
      onConnected: (
        closeHere: (id: string) => Effect.Effect<unknown>,
      ) => Effect.Effect<unknown> = () => Effect.void,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const connection = { deviceId, events: yield* Queue.unbounded<LeadNotifyEvent>() };
          yield* Effect.acquireRelease(
            Effect.sync(() => connections.add(connection)),
            () => Effect.sync(() => connections.delete(connection)),
          );
          yield* onConnected((id) => Queue.offer(connection.events, { type: "close", id }));
          return Stream.fromQueue(connection.events);
        }),
      ),
    reply: (reply: LeadNotifyReply) =>
      Effect.suspend(() => {
        const answer = waiting.get(reply.id);
        if (answer !== undefined) return Deferred.succeed(answer, reply);
        // It went to another device meanwhile, and this one may show it after it was to close it.
        return reply.shown ? close(reply.id) : Effect.void;
      }),
    /** Every app that answers, the one used last first. */
    answering: Effect.suspend(() =>
      Effect.forEach(
        [...connections],
        (connection) =>
          Effect.gen(function* () {
            const id = yield* random.uuidV4();
            const reply = yield* ask(connection, id, { type: "ask", id }, ANSWER_WITHIN);
            return reply === null
              ? []
              : [{ deviceId: connection.deviceId, idleMs: reply.idleMs, connection }];
          }),
        { concurrency: "unbounded" },
      ),
    ).pipe(
      Effect.map((answers): ReadonlyArray<AnsweringDevice> =>
        answers.flat().toSorted((left, right) => left.idleMs - right.idleMs),
      ),
    ),
    /** Whether the user got to see it there. */
    show: (device: AnsweringDevice, id: string, shown: ShownLead) =>
      showOn(device.connection, id, shown, false),
    /** Puts it in place of what is shown there under this id. Null when the app is not connected. */
    correct: (deviceId: string, id: string, shown: ShownLead) =>
      Effect.suspend((): Effect.Effect<boolean | null> => {
        const connection = [...connections].findLast((one) => one.deviceId === deviceId);
        return connection === undefined
          ? Effect.succeed(null)
          : showOn(connection, id, shown, true);
      }),
    /** One browser may have the app open more than once, and each page knows only its own. */
    isOpenTwice: (deviceId: string) =>
      [...connections].filter((one) => one.deviceId === deviceId).length > 1,
    /** Whether one is connected besides this one, or any at all. */
    hasOther: (deviceId: string | undefined) =>
      [...connections].some((one) => one.deviceId !== deviceId),
    close,
  };
});
