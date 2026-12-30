/**
 * Fork: a lead's check-ins. Each is a scheduled task of the user's, so the time, a restart and the
 * switch are the service's. This decides whether one that is due is worth a turn: a lead's context
 * is large, so it gets none when T3 Code itself can see that there is nothing to say.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  checkInLeadId,
  isCheckInTask,
  isLeadThread,
  leadCheckInInstructions,
  ledByTag,
  timeZoneOf,
} from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { SNOOZE_TELL_MESSAGE_PREFIX } from "@t3tools/shared/questionSnooze";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { leadThreadsOn } from "../orchestration-v2/LeadThreadTurnFork.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { nextScheduledRunAt } from "./Schedule.ts";

const MINUTE = 60_000;
/** The user's night: check-ins due in it wait for its end and come as one. */
const NIGHT_FROM = 22;
const NIGHT_UNTIL = 7;
/** How long after the user's last message a lead still counts as busy with them. */
const CONVERSATION_MS = 10 * MINUTE;
const BUSY_RETRY_MS = 2 * MINUTE;

const LIVE = new Set<OrchestrationV2ThreadShell["status"]>([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

type Threads = Pick<
  ThreadManagementService["Service"],
  "getThreadShell" | "getShellSnapshot" | "getProjectThreadRecords"
>;

const ms = (at: DateTime.DateTime | null | undefined): number =>
  at == null ? 0 : DateTime.toEpochMillis(at);

/** When the user's night ends, or null by day. */
const nightEndsAt = (now: DateTime.DateTime, timeZone: string | null): DateTime.DateTime | null => {
  const zone = timeZone === null ? Option.none() : DateTime.zoneMakeNamed(timeZone);
  const local = DateTime.setZone(now, Option.getOrElse(zone, DateTime.zoneMakeLocal));
  const { hour } = DateTime.toParts(local);
  if (hour < NIGHT_FROM && hour >= NIGHT_UNTIL) return null;
  return nextScheduledRunAt({ type: "fixed_time", timeOfDay: `0${NIGHT_UNTIL}:00` }, local);
};

/** The last check-in the lead got, or when the user switched them on. */
const lastCheckInAt = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, task: ScheduledTask) {
  // Message ids name the task and end in the time, so the primary key finds the newest.
  const prefix = `scheduled-task-message:${task.id}:`;
  const [row] = yield* sql<{ readonly created_at: string }>`
    SELECT created_at FROM orchestration_v2_projection_messages
    WHERE message_id > ${prefix} AND message_id < ${`${prefix}:`}
    ORDER BY message_id DESC LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  const createdMs = ms(DateTime.makeUnsafe(task.createdAt));
  return row === undefined
    ? createdMs
    : Math.max(createdMs, ms(DateTime.makeUnsafe(row.created_at)));
});

const led = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threads: Threads,
  leadId: ThreadId,
  sinceIso: string,
) {
  const rows = yield* sql<{ readonly thread_id: ThreadId }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL AND thread_id <> ${leadId}
      AND CASE WHEN json_valid(payload_json) THEN
        (json_extract(payload_json, '$.settledOverride') IS NOT 'settled' OR updated_at > ${sinceIso})
        AND (
          (
            json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_extract(payload_json, '$.lineage.parentThreadId') = ${leadId}
          )
          OR EXISTS (
            SELECT 1 FROM json_each(payload_json, '$.tags') tag WHERE tag.value = ${ledByTag(leadId)}
          )
        )
      ELSE 0 END
  `.pipe(NodeSqliteClient.readOnly);
  if (rows.length === 0) return [];
  const snapshot = yield* threads.getShellSnapshot({
    location: "active",
    threadIds: rows.map(({ thread_id }) => thread_id),
  });
  return snapshot.threads;
});

/** Works, waits for something and goes on by itself, or asks. */
const isAtWork = (shell: OrchestrationV2ThreadShell): boolean =>
  LIVE.has(shell.status) ||
  shell.pendingRuntimeRequest !== null ||
  (shell.pendingBackgroundTasks ?? []).length > 0;

/** A new question is no change: the user sees its card. */
const changedAfter = (shell: OrchestrationV2ThreadShell, since: number): boolean =>
  [shell.createdAt, shell.latestRunStartedAt, shell.latestRunCompletedAt].some(
    (at) => ms(at) > since,
  ) ||
  (shell.pullRequests ?? []).some(
    ({ snapshot }) => snapshot?.updatedAt != null && Date.parse(snapshot.updatedAt) > since,
  );

type Verdict = "send" | "skip" | { readonly later: DateTime.DateTime };

const decide = Effect.fn("LeadCheckIn.decide")(function* (
  sql: SqlClient.SqlClient,
  threads: Threads,
  task: ScheduledTask & { readonly threadId: ThreadId },
  now: DateTime.DateTime,
) {
  const lead = yield* threads.getThreadShell(task.threadId);
  const nowMs = ms(now);
  if (
    !leadThreadsOn() ||
    lead === null ||
    !isLeadThread(lead) ||
    lead.settledOverride === "settled" ||
    lead.archivedAt !== null ||
    lead.deletedAt !== null ||
    ms(lead.snoozedUntil) > nowMs
  ) {
    return "skip";
  }
  const morning = nightEndsAt(now, timeZoneOf(lead));
  if (morning !== null) return { later: morning };
  if (LIVE.has(lead.status) || nowMs - ms(lead.latestUserAuthoredMessageAt) < CONVERSATION_MS) {
    return { later: DateTime.makeUnsafe(nowMs + BUSY_RETRY_MS) };
  }
  // A lead the user stopped stays stopped, and a failed one shows that itself.
  if (lead.status !== "completed") return "skip";

  // What came before the lead last wrote to the user, it knew when it wrote.
  const since = Math.max(yield* lastCheckInAt(sql, task), ms(lead.leadSpokeAt));
  const sinceIso = DateTime.formatIso(DateTime.makeUnsafe(since));
  const children = yield* led(sql, threads, lead.id, sinceIso);
  if (!children.some(isAtWork)) {
    // Threads on linked machines are not here, but the lead's own record says which still work.
    const { subagents } = yield* threads.getProjectThreadRecords(
      { projectId: lead.projectId, threadId: lead.id },
      ["subagents"],
      { subagentStatuses: ["pending", "running", "waiting"] },
    );
    if (!subagents.some(({ remoteChild }) => remoteChild !== undefined)) return "skip";
  }
  if (children.some((child) => changedAfter(child, since))) return "send";
  // A report woke the lead, also from a thread on a linked machine.
  const [turn] = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_messages message
      ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
    WHERE run.thread_id = ${lead.id} AND run.completed_at > ${sinceIso}
      AND json_extract(run.payload_json, '$.startedAt') > ${sinceIso}
      AND (
        json_extract(message.payload_json, '$.createdBy') IS NOT 'user'
        OR json_extract(message.payload_json, '$.scheduledTaskId') IS NOT NULL
      )
      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NOT ${task.id}
      AND message.message_id NOT LIKE ${`${SNOOZE_TELL_MESSAGE_PREFIX}%`}
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  return turn === undefined ? "skip" : "send";
});

const isBoundCheckIn = (
  task: ScheduledTask,
): task is ScheduledTask & { readonly threadId: ThreadId } =>
  isCheckInTask(task.id) && task.threadId !== null;

/**
 * ScheduledTaskService's hook before a timed run. True when the check-in must not go out now; its
 * next time is stored then, unless the user changed the task meanwhile.
 */
export const holdsCheckIn = Effect.fn("LeadCheckIn.holds")(function* (
  sql: SqlClient.SqlClient,
  threads: Threads,
  task: ScheduledTask,
  now: DateTime.DateTime,
) {
  if (!isBoundCheckIn(task) || task.nextRunAt === null) return false;
  const verdict: Verdict = yield* decide(sql, threads, task, now).pipe(
    // Looking again soon costs nothing; a turn for no reason would.
    Effect.catch((cause) =>
      Effect.logWarning("Could not decide on a lead's check-in", { taskId: task.id, cause }).pipe(
        Effect.as({ later: DateTime.makeUnsafe(ms(now) + BUSY_RETRY_MS) }),
      ),
    ),
  );
  if (verdict === "send") return false;
  const next =
    verdict === "skip"
      ? nextScheduledRunAt(task.schedule, now, DateTime.makeUnsafe(task.nextRunAt))
      : verdict.later;
  yield* sql`
      UPDATE scheduled_tasks
      SET next_run_at = ${next === null ? null : DateTime.formatIso(DateTime.toUtc(next))}
      WHERE task_id = ${task.id} AND next_run_at IS ${task.nextRunAt}
        AND updated_at = ${task.updatedAt}
    `;
  return true;
});

/**
 * ScheduledTaskService's hook where it moves a time that is too far away for its interval, as a
 * wrong clock saves it. A check-in held until the user's morning is that far away on purpose.
 */
export const waitsForMorning = Effect.fn("LeadCheckIn.waitsForMorning")(function* (
  threads: Pick<Threads, "getThreadShell">,
  row: { readonly task_id: string; readonly next_run_at: string },
  now: DateTime.DateTime,
) {
  const leadId = checkInLeadId(row.task_id);
  if (leadId === null) return false;
  const lead = yield* threads
    .getThreadShell(ThreadId.make(leadId))
    .pipe(Effect.orElseSucceed(() => null));
  if (lead === null) return false;
  const morning = nightEndsAt(now, timeZoneOf(lead));
  return morning !== null && ms(morning) === ms(DateTime.makeUnsafe(row.next_run_at));
});

/** ScheduledTaskService's hook for what a run sends: a check-in gets its rules in front. */
export const withCheckInRules = Effect.fn("LeadCheckIn.withRules")(function* (
  sql: SqlClient.SqlClient,
  task: ScheduledTask,
) {
  if (!isBoundCheckIn(task)) return task.prompt;
  const since = yield* lastCheckInAt(sql, task).pipe(
    Effect.orElseSucceed(() => ms(DateTime.makeUnsafe(task.createdAt))),
  );
  return `${leadCheckInInstructions(DateTime.formatIso(DateTime.makeUnsafe(since)))}\n\n${task.prompt}`;
});
