/**
 * Fork: moves a thread together with threads under it. Each machine first pauses its own threads
 * (ThreadMoveGuardFork.ts) and, once all of them are quiet, moves them one after the other, children
 * before their parent. So what a stop leaves is a family that is spread over machines, which
 * FamilyLinksFork.ts keeps together. The database holds how far it is.
 */
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  FamilyMoveError,
  type FamilyMoveInspected,
  type FamilyMoveJob,
  type FamilyMoveObstacle,
  FamilyMovePlan,
  type FamilyMovePlanThread,
  type FamilyMoveThreadState,
} from "@t3tools/contracts/familyMoveRpc";
import {
  canStopNativeSubagent,
  isProviderNativeSubagentThread,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { familyPointer, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  asReporting,
  CarriedMessage,
  parentOf,
  taskOfTurn,
} from "../../orchestration-v2/FamilyUpdateFork.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  cutIds,
  cutOf,
  dropCutId,
  pausesForFamilyMove,
  untrueCuts,
} from "../../orchestration-v2/ThreadMoveGuardFork.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { makeElsewhere } from "./FamilyElsewhereFork.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as ThreadDeparture from "./ThreadDepartureFork.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

const LOOK_EVERY = "2 seconds";
const REACH_EVERY_MS = 15_000;
const ARCHIVED = "Unarchive the thread to move it.";
const KEPT_FOR = { days: 1 } as const;
const INSPECTED_AT_ONCE = 8;

const PlanJson = Schema.fromJsonString(FamilyMovePlan);
const encodePlan = Schema.encodeEffect(PlanJson);
const decodePlan = Schema.decodeEffect(PlanJson);

/**
 * `waiting`: works as before. `starting`: asked to pause, and its own record does not say so yet.
 * `stopping`: the user stopped the move meanwhile, so it stays unless it has left by then.
 * `moving`: paused, or on its way, as its own record says. `leaving`: all are quiet and it goes now.
 */
type RowState =
  | "waiting"
  | "starting"
  | "stopping"
  | "leaving"
  | "moving"
  | "moved"
  | "failed"
  | "stopped"
  | "gone";
interface Row {
  readonly move_id: string;
  readonly thread_id: ThreadId;
  readonly state: RowState;
  readonly error: string | null;
  readonly to_environment_id: EnvironmentId | null;
  readonly to_thread_id: ThreadId | null;
}
interface Job {
  readonly plan: FamilyMovePlan;
  readonly startedAt: string;
  readonly rows: ReadonlyArray<Row>;
}

const isGoing = ({ state }: Pick<Row, "state">) =>
  state === "starting" || state === "stopping" || state === "moving" || state === "leaving";
const isOpen = (row: Pick<Row, "state">) => row.state === "waiting" || isGoing(row);
/** Its status names the newest turn, so that of one with a message in the queue is "queued". */
const isInTurn = (shell: OrchestrationV2ThreadShell | null) =>
  (shell?.activityRunStatus ?? null) !== null;
const isFamilyMoveError = Schema.is(FamilyMoveError);
const unavailable = (cause: unknown) =>
  isFamilyMoveError(cause)
    ? cause
    : new FamilyMoveError({ reason: "failed", message: "This machine could not do that yet." });
const refused = (message: string) => new FamilyMoveError({ reason: "refused", message });

const WAS_CUT =
  "Your last turn was cut off: the user stopped it so that this thread could move to another machine. What you were in the middle of may be incomplete, and commands and subagents you had running are gone. Check the state of your work, then carry on.";
const LOST_SUBAGENTS =
  "Your subagents were cut off: the user stopped them so that this thread could move to another machine. What they were in the middle of may be incomplete, and no report of them will come. Check the state of their work, then carry on.";

export class FamilyMove extends Context.Service<
  FamilyMove,
  {
    /** Whether these threads can go to that machine, and what each would leave behind. */
    readonly inspect: (input: {
      readonly destination: EnvironmentId;
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly leaves: boolean;
    }) => Effect.Effect<ReadonlyArray<FamilyMoveInspected>, FamilyMoveError>;
    /** Starts this machine's part, unless the tree is not the one the user saw. */
    readonly start: (input: {
      readonly plan: FamilyMovePlan;
      readonly check: boolean;
    }) => Effect.Effect<void, FamilyMoveError>;
    readonly stop: (id: string) => Effect.Effect<void, FamilyMoveError>;
    /** For the user only: ends the turns this machine's part waits for. */
    readonly stopTurns: (id: string) => Effect.Effect<void, FamilyMoveError>;
    readonly retry: (input: {
      readonly id: string;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, FamilyMoveError>;
    readonly changes: Stream.Stream<ReadonlyArray<FamilyMoveJob>>;
  }
>()("t3/peer/handoff/FamilyMoveFork/FamilyMove") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const departure = yield* ThreadDeparture.ThreadDeparture;
  const handoffs = yield* ThreadHandoff.ThreadHandoff;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const here = yield* environment.getEnvironmentId;
  const elsewhereOf = yield* makeElsewhere;
  const scope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  const wake = yield* Queue.sliding<void>(1);
  const oneStep = yield* Semaphore.make(1);
  const shown = yield* SubscriptionRef.make<ReadonlyArray<FamilyMoveJob>>([]);
  /** Threads this process is asking to pause right now. */
  const starting = new Set<ThreadId>();
  /** Threads that would be quiet if their subagents were done. */
  const waitForSubagents = new Set<ThreadId>();
  const reached = new Map<EnvironmentId, { readonly at: number; readonly answers: boolean }>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const soon = Queue.offer(wake, undefined);

  const jobs = Effect.gen(function* () {
    const moves = yield* sql<{ readonly plan_json: string; readonly started_at: string }>`
      SELECT plan_json, started_at FROM t3_fork_family_moves ORDER BY started_at`;
    if (moves.length === 0) return [];
    const rows = yield* sql<Row>`
      SELECT move_id, thread_id, state, error, to_environment_id, to_thread_id
      FROM t3_fork_family_move_threads ORDER BY place`;
    return yield* Effect.forEach(moves, (move) =>
      Effect.map(decodePlan(move.plan_json), (plan): Job => ({
        plan,
        startedAt: move.started_at,
        rows: rows.filter((row) => row.move_id === plan.id),
      })),
    );
  });

  const set = Effect.fnUntraced(function* (
    row: Pick<Row, "move_id" | "thread_id">,
    state: RowState,
    more: { readonly error?: string; readonly to?: FamilyMoveThreadState["to"] } = {},
  ) {
    yield* sql`
      UPDATE t3_fork_family_move_threads SET state = ${state}, error = ${more.error ?? null},
        to_environment_id = ${more.to?.environmentId ?? null},
        to_thread_id = ${more.to?.threadId ?? null}, changed_at = ${yield* nowIso}
      WHERE move_id = ${row.move_id} AND thread_id = ${row.thread_id}`;
  });
  /** How asking a thread to leave ended. After a stop, `follow` finds out itself. */
  const asked = Effect.fnUntraced(function* (row: Row, state: RowState, error?: string) {
    yield* sql`
      UPDATE t3_fork_family_move_threads SET state = ${state}, error = ${error ?? null},
        changed_at = ${yield* nowIso}
      WHERE move_id = ${row.move_id} AND thread_id = ${row.thread_id} AND state = 'starting'`;
  });

  /** Whether a subagent that could not follow it still works for this thread. */
  const noteSubagents = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    destination: EnvironmentId,
  ) {
    const working = (shell.pendingBackgroundTasks ?? []).filter(({ kind }) => kind === "subagent");
    const followed =
      working.length === 0 ? undefined : yield* departure.followed(shell.id, destination);
    const isKept = working.some(({ taskId }) => followed?.has(taskId) !== true);
    if (isKept) waitForSubagents.add(shell.id);
    else waitForSubagents.delete(shell.id);
    return isKept;
  });

  /** Asked again after a while only, as a thread can work for hours. */
  const answers = Effect.fnUntraced(function* (environmentId: EnvironmentId, now: boolean) {
    const at = yield* Clock.currentTimeMillis;
    const last = reached.get(environmentId);
    if (!now && last !== undefined && at - last.at < REACH_EVERY_MS) return last.answers;
    const answer = Option.isSome(yield* links.resolve(environmentId).pipe(Effect.option));
    reached.set(environmentId, { at, answers: answer });
    return answer;
  });

  const describe = Effect.fnUntraced(function* (job: Job) {
    const states = yield* Effect.forEach(job.rows, (row) =>
      Effect.gen(function* () {
        const base = {
          threadId: row.thread_id,
          ...(row.error === null ? {} : { error: row.error }),
          ...(row.to_environment_id === null || row.to_thread_id === null
            ? {}
            : { to: { environmentId: row.to_environment_id, threadId: row.to_thread_id } }),
        };
        const waitsFor = waitForSubagents.has(row.thread_id)
          ? { waitsFor: "subagents" as const }
          : {};
        if (row.state === "waiting") return { ...base, ...waitsFor, state: row.state };
        if (row.state === "starting") return { ...base, state: "waiting" as const };
        if (row.state === "stopping" || row.state === "leaving")
          return { ...base, state: "moving" as const };
        if (row.state !== "moving") return { ...base, state: row.state };
        const shell = yield* threads.getThreadShell(row.thread_id);
        const handoff = shell?.handoff;
        return {
          ...base,
          ...(handoff?.state !== "pending"
            ? { state: "moving" as const }
            : waitForSubagents.has(row.thread_id) || isInTurn(shell)
              ? { ...waitsFor, state: "finishing" as const }
              : { state: "waiting" as const }),
          ...(handoff?.state === "departing" && handoff.confirmingImport === true
            ? { mayBeThere: true }
            : {}),
        };
      }),
    );
    const open = job.rows.some(isOpen);
    const shownJob: FamilyMoveJob = {
      plan: job.plan,
      startedAt: job.startedAt,
      pauses: true,
      paused: open && reached.get(job.plan.destination.environmentId)?.answers === false,
      threads: states,
    };
    return shownJob;
  });

  const show = Effect.gen(function* () {
    const next = yield* Effect.forEach(yield* jobs, describe);
    if (!Equal.equals(next, yield* SubscriptionRef.get(shown)))
      yield* SubscriptionRef.set(shown, next);
  });

  /** The word that a turn was cut off, where nothing was: it came to its end by itself. */
  const dropUntrueCuts = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued"],
      });
      const cuts = runs.flatMap(({ userMessageId }) => cutOf(userMessageId)?.runId ?? []);
      if (cuts.length === 0) return;
      const ended = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: cuts });
      const isUntrue = yield* untrueCuts(threads, threadId, ended.runs);
      for (const note of runs.filter(isUntrue)) {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(dropCutId(note.id)),
          threadId,
          runId: note.id,
        });
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  /** Ends the pause of a thread, which starts what waited in it. */
  const release = (row: Row, handoffId: string) =>
    Effect.andThen(
      dropUntrueCuts(row.thread_id),
      handoffs.cancel({ threadId: row.thread_id, handoffId }),
    );
  /** Ends its move for a stop. One that has left just now is followed on. */
  const keep = (row: Row, handoffId: string) =>
    release(row, handoffId).pipe(
      Effect.andThen(set(row, "stopped")),
      Effect.catchTags({ ThreadHandoffError: () => Effect.void }),
    );

  /** What became of a thread that was asked to leave. */
  const follow = Effect.fnUntraced(function* (job: Job, row: Row) {
    if (starting.has(row.thread_id)) return;
    const shell = yield* threads.getThreadShell(row.thread_id);
    const handoff = shell?.handoff;
    const { environmentId } = job.plan.destination;
    if (shell === null || shell.deletedAt !== null) return yield* set(row, "gone");
    switch (handoff?.state) {
      case "departed": {
        const to = { environmentId: handoff.environmentId, threadId: handoff.threadId };
        return yield* set(row, to.environmentId === environmentId ? "moved" : "gone", { to });
      }
      case "departing":
        return row.state === "moving" ? undefined : yield* set(row, "moving");
      case "pending":
        if (row.state === "stopping") return yield* keep(row, handoff.handoffId);
        // The user archived it during the pause, so it stays, and nothing starts in it.
        if (shell.archivedAt !== null) {
          yield* release(row, handoff.handoffId);
          return yield* set(row, "failed", { error: ARCHIVED });
        }
        // Nobody knows how long that machine is off, so until then it works on as before.
        if (!(yield* answers(environmentId, false))) {
          yield* release(row, handoff.handoffId);
          return yield* set(row, "waiting");
        }
        // `step` looks again whether it can leave.
        return row.state === "moving" ? undefined : yield* set(row, "moving");
      case "failed": {
        if (row.state === "starting") return yield* set(row, "waiting");
        if (row.state === "stopping") return yield* keep(row, handoff.handoffId);
        if (yield* answers(environmentId, true))
          return yield* set(row, "failed", { error: handoff.lastError });
        yield* handoffs.cancel({ threadId: row.thread_id, handoffId: handoff.handoffId });
        return yield* set(row, "waiting");
      }
      default:
        // A stop of the server came before the thread was marked. Else the user kept it here.
        return yield* set(row, row.state === "starting" ? "waiting" : "stopped");
    }
  });

  /** Asks a thread to finish its turn and start no other. */
  const pause = Effect.fnUntraced(function* (job: Job, row: Row, planned: FamilyMovePlanThread) {
    const { environmentId } = job.plan.destination;
    const moveOf = Effect.map(
      threads.getThreadShell(row.thread_id),
      (shell) => shell?.handoff?.handoffId,
    );
    const before = yield* moveOf;
    starting.add(row.thread_id);
    yield* set(row, "starting");
    yield* handoffs
      .start({
        threadId: row.thread_id,
        environmentId,
        family: job.plan.id,
        ...(planned.projectId === undefined ? {} : { projectId: planned.projectId }),
        ...(planned.turnItemId === undefined ? {} : { turnItemId: planned.turnItemId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.andThen(asked(row, "moving")),
        Effect.catchTags({
          ThreadHandoffError: Effect.fnUntraced(function* (error) {
            // It began, so its own record says how it ended.
            if ((yield* moveOf) !== before) return yield* asked(row, "moving");
            yield* (yield* answers(environmentId, true))
              ? asked(row, "failed", error.message)
              : asked(row, "waiting");
          }),
        }),
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => starting.delete(row.thread_id)),
            soon,
          ),
        ),
        Effect.forkIn(scope),
      );
  });

  /** A turn of it runs, or goes on by itself soon: after a restart, or once a subagent is done. */
  const isAtWork = Effect.fnUntraced(function* (threadId: ThreadId, destination: EnvironmentId) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return false;
    if (isInTurn(shell)) {
      waitForSubagents.delete(threadId);
      return true;
    }
    if (yield* noteSubagents(shell, destination)) return true;
    const resumes = yield* sql`
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
        AND effect_type = 'provider-runtime.continue' LIMIT 1`.pipe(NodeSqliteClient.readOnly);
    return resumes.length > 0;
  });

  const rowsNow = (job: Job) =>
    Effect.map(jobs, (all) => all.find(({ plan }) => plan.id === job.plan.id)?.rows ?? []);

  const step = Effect.fnUntraced(function* (job: Job) {
    for (const row of job.rows) if (isGoing(row)) yield* follow(job, row);
    const { environmentId } = job.plan.destination;
    const planned = new Map(
      job.plan.threads
        .filter((thread) => thread.environmentId === here)
        .map((thread) => [thread.threadId, thread]),
    );
    const before = (yield* rowsNow(job)).filter(isOpen);
    if (before.length === 0 || !(yield* answers(environmentId, false))) return;
    for (const row of before) {
      if (row.state !== "waiting") continue;
      const shell = yield* threads.getThreadShell(row.thread_id);
      if (shell === null || shell.deletedAt !== null) yield* set(row, "gone");
      else if (shell.archivedAt !== null) yield* set(row, "failed", { error: ARCHIVED });
      else if (shell.handoff?.state === "departed")
        yield* set(row, "gone", {
          to: { environmentId: shell.handoff.environmentId, threadId: shell.handoff.threadId },
        });
      else yield* pause(job, row, planned.get(row.thread_id)!);
    }
    const rows = (yield* rowsNow(job)).filter(isOpen);
    let isQuiet = true;
    for (const row of rows) {
      const shell = yield* threads.getThreadShell(row.thread_id);
      // Another one is on its way, or not all are paused yet.
      if (row.state !== "moving" || shell === null || !pausesForFamilyMove(shell)) return;
      // No early end: each says whether it is its subagents that keep it.
      if (yield* isAtWork(row.thread_id, environmentId)) isQuiet = false;
    }
    if (!isQuiet) return;
    // A parent goes once nothing under it here is still to go.
    const held = new Set<ThreadId>();
    for (const row of rows) {
      const seen = new Set<string>();
      for (
        let parent = planned.get(row.thread_id)?.parent ?? null;
        parent !== null && !seen.has(`${parent.environmentId}/${parent.threadId}`);
        parent = parentIn(job.plan, parent)
      ) {
        seen.add(`${parent.environmentId}/${parent.threadId}`);
        if (parent.environmentId === here) held.add(parent.threadId);
      }
    }
    const next = rows.find(({ thread_id: threadId }) => !held.has(threadId));
    if (next === undefined) return;
    yield* dropUntrueCuts(next.thread_id);
    yield* set(next, "leaving");
    yield* handoffs.settle(next.thread_id).pipe(Effect.ensuring(soon), Effect.forkIn(scope));
  });

  const parentIn = (
    plan: FamilyMovePlan,
    { environmentId, threadId }: NonNullable<FamilyMovePlanThread["parent"]>,
  ) =>
    plan.threads.find(
      (thread) => thread.environmentId === environmentId && thread.threadId === threadId,
    )?.parent ?? null;

  /** One look at everything. True while something is left to do. */
  const look = oneStep.withPermit(
    Effect.gen(function* () {
      const open = (yield* jobs).filter(({ rows }) => rows.some(isOpen));
      yield* Effect.forEach(open, (job) => Effect.ignoreCause(step(job), { log: true }), {
        discard: true,
      });
      yield* show;
      return open.length > 0;
    }),
  );

  const inspect: FamilyMove["Service"]["inspect"] = Effect.fn("FamilyMove.inspect")(function* ({
    destination,
    threadIds,
    leaves,
  }) {
    const linked = yield* links.list;
    const link = linked.find(({ environmentId }) => environmentId === destination);
    const peer =
      link === undefined || link.status !== "reachable"
        ? undefined
        : Option.getOrUndefined(yield* links.resolve(destination).pipe(Effect.option));
    const linkObstacle: FamilyMoveObstacle | null =
      destination === here
        ? null
        : link === undefined
          ? { code: "not-linked" }
          : link.status === "expired"
            ? { code: "link-expired" }
            : peer === undefined
              ? { code: "offline" }
              : link.access === "read-only"
                ? { code: "read-only" }
                : null;
    const rows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs WHERE status = 'queued'`.pipe(
      NodeSqliteClient.readOnly,
    );
    const queued = new Set(rows.map(({ thread_id }) => thread_id));
    // Threads share folders and projects, and each answer takes a process or a call.
    const once = <Key, A, E>(ask: (key: Key) => Effect.Effect<A, E>) => {
      const known = new Map<Key, Effect.Effect<A, E>>();
      return (key: Key) =>
        Effect.gen(function* () {
          const before = known.get(key);
          if (before !== undefined) return yield* before;
          const answer = yield* Effect.cached(ask(key));
          known.set(key, answer);
          return yield* answer;
        });
    };
    const folderOf = once((projectId: ProjectId) =>
      projects.getById(projectId).pipe(
        Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    const isGit = once((cwd: string) => git.canPack(cwd));
    const placeOf = new Map<ProjectId, Effect.Effect<boolean | string>>();
    const needsProject = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      const before = placeOf.get(thread.projectId);
      if (before !== undefined) return yield* before;
      const answer = yield* Effect.cached(
        handoffs.projectThere(thread, destination).pipe(
          Effect.map(({ projectId }) => projectId === null),
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
      );
      placeOf.set(thread.projectId, answer);
      return yield* answer;
    });
    const answerOf = Effect.fnUntraced(function* (
      thread: OrchestrationV2AppThread,
      cwd: string | undefined,
    ) {
      const known = { threadId: thread.id, projectId: thread.projectId };
      const is = (code: FamilyMoveObstacle["code"], detail?: string): FamilyMoveInspected => ({
        ...known,
        obstacle: { code, ...(detail === undefined ? {} : { detail }) },
      });
      const isThere: FamilyMoveInspected = { ...known, obstacle: null };
      const { handoff, linkOrigin } = thread;
      if (handoff?.state === "departed") return is("moved", handoff.label);
      if (handoff?.state === "departing" || handoff?.state === "pending") return is("moving");
      if (thread.archivedAt !== null) return is("archived");
      if (linkOrigin !== undefined && linkOriginIsFenced(linkOrigin)) return is("limited");
      if (linkObstacle !== null) return { ...known, obstacle: linkObstacle };
      // Asked only for what is under it.
      if (destination === here) return isThere;
      // One that can do all this may still refuse what waits in the queue.
      if (
        peer !== undefined &&
        (queued.has(thread.id) || peer.capabilities.wholeThreadImport !== true)
      ) {
        const kept = yield* departure.movesWhole(thread, destination).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
        if (kept !== null) return is("other", kept);
      }
      if (cwd !== undefined && !(yield* isGit(cwd)))
        return (yield* handoffs.movesScratch(thread)) ? isThere : is("folder");
      const needs = yield* needsProject(thread);
      if (typeof needs === "string") return is("other", needs);
      return { ...isThere, ...(needs ? { needsProject: true } : {}) };
    });
    const one = Effect.fnUntraced(function* (threadId: ThreadId) {
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null) return [];
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      const cwd = thread.worktreePath ?? (yield* folderOf(thread.projectId));
      const answer = yield* answerOf(thread, cwd);
      return [leaves ? { ...answer, leaves: yield* departure.leaves(threadId, cwd) } : answer];
    });
    const [inspected, elsewhere] = yield* Effect.all(
      [
        Effect.forEach(threadIds, one, { concurrency: INSPECTED_AT_ONCE }),
        leaves ? Effect.undefined : elsewhereOf(threadIds, linked),
      ],
      { concurrency: 2 },
    );
    return inspected
      .flat()
      .map((answer) =>
        elsewhere === undefined ? answer : { ...answer, elsewhere: elsewhere(answer.threadId) },
      );
  }, Effect.mapError(unavailable));

  /** Threads here that differ from the tree the user saw. */
  const changedSince = Effect.fnUntraced(function* (plan: FamilyMovePlan) {
    const changed = new Set<ThreadId>();
    const mine = new Map(
      plan.threads
        .filter(({ environmentId }) => environmentId === here)
        .map((thread) => [thread.threadId, thread]),
    );
    for (const { threadId, pointer, moves } of mine.values()) {
      const shell = yield* threads.getThreadShell(threadId);
      const isHere =
        shell !== null &&
        shell.deletedAt === null &&
        shell.archivedAt === null &&
        shell.handoff?.state !== "departed";
      const isRoot = threadId === plan.root.threadId && plan.root.environmentId === here;
      if (!isHere ? moves : !isRoot && familyPointer(shell) !== pointer) changed.add(threadId);
    }
    const inPlan = new Set(plan.threads.map((one) => `${one.environmentId}/${one.threadId}`));
    const tags = new Set<string | null>(plan.threads.map(({ threadId }) => ledByTag(threadId)));
    const live = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL AND json_valid(payload_json) AND (
        json_type(payload_json, '$.delegatedFrom') = 'object'
        OR json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        OR payload_json LIKE '%"fork:led-by:%'
      )`.pipe(NodeSqliteClient.readOnly);
    for (const { thread_id: threadId } of live) {
      if (mine.has(threadId)) continue;
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.handoff?.state === "departed") continue;
      const parent = parentOf(shell, here);
      // A lead under a lead names it by its tag alone.
      const isUnder =
        parent === null
          ? tags.has(ledByTagOf(shell))
          : inPlan.has(`${parent.environmentId}/${parent.threadId}`);
      if (isUnder && shell.lineage.workflowStep !== true && !isProviderNativeSubagentThread(shell))
        changed.add(threadId);
    }
    return [...changed];
  });

  const start: FamilyMove["Service"]["start"] = Effect.fn("FamilyMove.start")(function* ({
    plan,
    check,
  }) {
    const known = yield* jobs;
    if (known.some((job) => job.plan.id === plan.id)) return;
    if (plan.destination.environmentId === here)
      return yield* refused("These threads are on this machine already.");
    if (Option.isNone(yield* links.get(plan.destination.environmentId)))
      return yield* refused("That environment is not linked.");
    const mine = plan.threads.filter(({ environmentId, moves }) => moves && environmentId === here);
    const open = new Set(
      known.flatMap(({ rows }) => rows.filter(isOpen).map((row) => row.thread_id)),
    );
    if (mine.some(({ threadId }) => open.has(threadId)))
      return yield* refused("Some of these threads are part of another move that is not done yet.");
    const threadIds = yield* changedSince(plan);
    if (threadIds.length > 0)
      return yield* new FamilyMoveError({
        reason: "changed",
        message: "The threads under this one changed since you looked.",
        threadIds,
      });
    if (check || mine.length === 0) return;
    const at = yield* nowIso;
    const depthOf = (thread: FamilyMovePlanThread) => {
      let depth = 0;
      for (let up = thread.parent; up !== null && depth < 64; up = parentIn(plan, up)) depth += 1;
      return depth;
    };
    const deepestFirst = mine
      .map((thread) => ({ thread, depth: depthOf(thread) }))
      .toSorted((left, right) => right.depth - left.depth);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO t3_fork_family_moves (id, plan_json, started_at)
          VALUES (${plan.id}, ${yield* encodePlan(plan)}, ${at})`;
        for (const [place, { thread }] of deepestFirst.entries())
          yield* sql`
            INSERT INTO t3_fork_family_move_threads (move_id, thread_id, place, state, changed_at)
            VALUES (${plan.id}, ${thread.threadId}, ${place}, 'waiting', ${at})`;
      }),
    );
    yield* show;
    yield* soon;
  }, Effect.mapError(unavailable));

  const rowsOf = (id: string) =>
    Effect.flatMap(jobs, (all) => {
      const job = all.find(({ plan }) => plan.id === id);
      return job === undefined
        ? Effect.fail(refused("This move is over."))
        : Effect.succeed(job.rows);
    });

  const stop: FamilyMove["Service"]["stop"] = Effect.fn("FamilyMove.stop")(
    function* (id) {
      for (const row of yield* rowsOf(id)) {
        if (row.state === "waiting") yield* set(row, "stopped");
        if (row.state === "starting") yield* set(row, "stopping");
        if (row.state !== "moving" && row.state !== "leaving") continue;
        const handoff = (yield* threads.getThreadShell(row.thread_id))?.handoff;
        // One that has left already cannot be called back: it may be there.
        if (handoff?.state === "pending") yield* keep(row, handoff.handoffId);
      }
      yield* show;
      yield* soon;
    },
    oneStep.withPermit,
    Effect.mapError(unavailable),
  );

  /**
   * Ends the turn of a paused thread, or the subagents that outlived it. The word of it waits there
   * or goes along, so the agent goes on.
   */
  const cutTurn = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { thread, runs, subagents } = yield* threads.getThreadRecords(
      threadId,
      ["runs", "subagents"],
      {
        runStatuses: ["preparing", "starting", "running", "waiting"],
        subagentStatuses: ["pending", "running", "waiting"],
      },
    );
    const run = runs[0];
    const native = subagents.filter(canStopNativeSubagent);
    const source = run?.id ?? native[0]?.runId;
    if (source == null) return;
    const ids = cutIds(
      source,
      native.length > 0 ? "subagents" : "turn",
      (yield* random.uuidV4()).replaceAll("-", ""),
    );
    const { runs: queued } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const isTold = queued.some(({ userMessageId }) => cutOf(userMessageId)?.runId === source);
    const { forkedFrom } = asReporting(thread);
    const taskId =
      (yield* taskOfTurn(projections, threadId, source)) ??
      (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    // First the word, or its parent would hear that its task has ended.
    const note = threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(ids.note),
      threadId,
      messageId: MessageId.make(ids.message),
      text: run === undefined ? LOST_SUBAGENTS : WAS_CUT,
      notification: {
        source: { kind: "system" },
        sourceRunId: source,
        outcome: "updated",
        summary:
          run === undefined
            ? "Subagents stopped to move the thread"
            : "Turn stopped to move the thread",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: threadId,
    });
    if (!isTold) yield* note.pipe(Effect.provideService(CarriedMessage, { taskId }));
    for (const { id, runId } of native)
      if (runId !== null)
        yield* threads
          .dispatch({
            type: "subagent.stop",
            commandId: CommandId.make(`${ids.stop}:${id}`),
            threadId,
            runId,
            subagentId: id,
          })
          .pipe(Effect.ignoreCause({ log: true }));
    if (run !== undefined)
      yield* threads.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(ids.stop),
        threadId,
        runId: run.id,
        reason: "Stopped to move the thread",
      });
  });

  const stopTurns: FamilyMove["Service"]["stopTurns"] = Effect.fn("FamilyMove.stopTurns")(
    function* (id) {
      for (const row of yield* rowsOf(id)) {
        if (row.state !== "moving") continue;
        const shell = yield* threads.getThreadShell(row.thread_id);
        if (shell === null || !pausesForFamilyMove(shell)) continue;
        // One that cannot be stopped keeps no other running.
        if (isInTurn(shell) || waitForSubagents.has(row.thread_id))
          yield* cutTurn(row.thread_id).pipe(Effect.ignoreCause({ log: true }));
      }
      yield* show;
      yield* soon;
    },
    oneStep.withPermit,
    Effect.mapError(unavailable),
  );

  const retry: FamilyMove["Service"]["retry"] = Effect.fn("FamilyMove.retry")(
    function* ({ id, threadId }) {
      const row = (yield* rowsOf(id)).find((one) => one.thread_id === threadId);
      if (row === undefined || (row.state !== "failed" && row.state !== "stopped"))
        return yield* refused("This thread is not waiting to be tried again.");
      yield* set(row, "waiting");
      yield* show;
      yield* soon;
    },
    oneStep.withPermit,
    Effect.mapError(unavailable),
  );

  yield* forkParked(
    Effect.gen(function* () {
      const before = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, KEPT_FOR));
      const old = (yield* jobs).filter(
        ({ startedAt, rows }) => startedAt < before && !rows.some(isOpen),
      );
      for (const { plan } of old) {
        yield* sql`DELETE FROM t3_fork_family_move_threads WHERE move_id = ${plan.id}`;
        yield* sql`DELETE FROM t3_fork_family_moves WHERE id = ${plan.id}`;
      }
      for (;;) {
        // Without a move there is nothing to look at until one begins.
        const isBusy = yield* look.pipe(
          // It has to go on, or what it paused would stay so.
          Effect.catchCause((cause) =>
            Effect.as(Effect.logWarning("Could not look after the family moves", cause), true),
          ),
        );
        const next = Queue.take(wake);
        yield* isBusy ? next.pipe(Effect.timeoutOption(LOOK_EVERY)) : next;
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  return FamilyMove.of({
    inspect,
    start,
    stop,
    stopTurns,
    retry,
    changes: SubscriptionRef.changes(shown),
  });
});

export const layer = Layer.effect(FamilyMove, make);
