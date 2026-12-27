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

  return {
    connect: (deviceId: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const connection = { deviceId, events: yield* Queue.unbounded<LeadNotifyEvent>() };
          yield* Effect.acquireRelease(
            Effect.sync(() => connections.add(connection)),
            () => Effect.sync(() => connections.delete(connection)),
          );
          return Stream.fromQueue(connection.events);
        }),
      ),
    reply: (reply: LeadNotifyReply) =>
      Effect.suspend(() => {
        const answer = waiting.get(reply.id);
        return answer === undefined ? Effect.void : Deferred.succeed(answer, reply);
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
      ask(device.connection, id, { type: "show", id, ...shown }, SHOW_WITHIN).pipe(
        Effect.map((reply) => reply?.shown === true),
      ),
    close: (id: string) =>
      Effect.forEach(connections, ({ events }) => Queue.offer(events, { type: "close", id }), {
        discard: true,
      }),
  };
});
