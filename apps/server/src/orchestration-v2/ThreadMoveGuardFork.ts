/** Fork: what a thread's move to another machine does to the copy here. */
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadHandoff,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** Why the history of a thread that moves, or has moved, may not change here. Null when it may. */
export const historyMoveBlocks = (
  { handoff }: Pick<OrchestrationV2AppThread, "handoff">,
  action: "rewinding" | "merging back",
): string | null => {
  switch (handoff?.state) {
    case "pending":
      return `Cancel the current machine move before ${action}.`;
    case "departing":
      return `This thread is moving to ${handoff.label}. Continue it there.`;
    case "departed":
      return `This thread moved to ${handoff.label}. Continue it there.`;
    default:
      return null;
  }
};

/** The runs that keep a thread from leaving. Queued ones do not when they go along. */
export const runsBlockingMove = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  handoff: OrchestrationV2ThreadHandoff | null,
): ReadonlyArray<OrchestrationV2Run> =>
  handoff?.state === "departing" && handoff.carriesQueue === true
    ? runs.filter((run) => run.status !== "queued")
    : runs;

/** A move that failed on its way gives the thread its turn back, so what waits there may start. */
export const releasesQueue = (command: {
  readonly expected: OrchestrationV2ThreadHandoff["state"] | null;
  readonly handoff: OrchestrationV2ThreadHandoff | null;
}): boolean => command.expected === "departing" && command.handoff?.state === "failed";

const QUEUE_CHANGES: ReadonlySet<string> = new Set([
  "queue.resume",
  "queued-run.start",
  "queued-run.reorder",
  "queued-run.cancel",
  "queued-run.edit",
  "queued-message.promote-to-steer",
]);

/** The queue is on its way with the thread, so a change here would do nothing there. */
export const queueMoveBlocks = <E>(
  { type }: { readonly type: string },
  thread: Effect.Effect<Pick<OrchestrationV2AppThread, "handoff">, E>,
): Effect.Effect<string | null, E> =>
  !QUEUE_CHANGES.has(type)
    ? Effect.succeed(null)
    : Effect.map(thread, ({ handoff }) =>
        handoff?.state === "departing"
          ? `This thread is moving to ${handoff.label}, and its waiting messages with it. Change them there.`
          : null,
      );

/**
 * Whether a message waits for a family's move instead of joining the turn that move waits for. What
 * the turn itself started still reports to it.
 */
export const waitsForFamilyMove = (
  { handoff }: Pick<OrchestrationV2AppThread, "handoff">,
  message: { readonly notification?: unknown; readonly delegatedCompletion?: unknown },
  mode: string,
): boolean =>
  handoff?.state === "pending" &&
  handoff.family !== undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  (mode === "steer_active" || mode === "restart_active");

/** A one-time task waits while its thread moves: it runs there, or here if the move fails. */
export const waitsForMove = (sql: SqlClient.SqlClient) => sql`(
  CASE WHEN json_valid(schedule_json) THEN json_extract(schedule_json, '$.type') = 'once' ELSE 0 END
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS moving
    WHERE moving.thread_id = scheduled_tasks.thread_id
      AND moving.payload_json ->> '$.handoff.state' = 'departing'
  ))`;
