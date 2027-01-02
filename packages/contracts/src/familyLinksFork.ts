/** Fork: how parent and child threads find each other again after one of them moved. */
import * as Schema from "effect/Schema";

import { EnvironmentId, NodeId, RunId, RuntimeRequestId, ThreadId } from "./baseSchemas.ts";
import { SaidToThread } from "./leadPlaceFork.ts";

export const FamilyThread = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export type FamilyThread = typeof FamilyThread.Type;

/** The thread alone, with those under it on its machine, or with all of them. */
export const FamilyMoveSuggestion = Schema.Literals(["thread", "machine", "everywhere"]);
export type FamilyMoveSuggestion = typeof FamilyMoveSuggestion.Type;

/** Why a link has not followed yet, and the machine it waits for. */
export const FamilyWait = Schema.Struct({
  reason: Schema.Literals(["offline", "unlinked", "old", "refused"]),
  machine: Schema.String,
});
export type FamilyWait = typeof FamilyWait.Type;

/** Where a child was before a move that nobody could confirm yet, to go back to if it is untrue. */
export const FamilyOrigin = Schema.Struct({
  ...FamilyThread.fields,
  label: Schema.String,
  runId: Schema.optionalKey(RunId),
});

/** The thread's parent moved. `taskId` is the new parent's record of it, if it keeps one. */
export const ParentMoved = Schema.Struct({
  type: Schema.Literal("parent"),
  from: FamilyThread,
  to: Schema.Struct({ ...FamilyThread.fields, title: Schema.String }),
  taskId: Schema.optionalKey(NodeId),
});
export type ParentMoved = typeof ParentMoved.Type;

/** A run that waited in a thread when it moved, and the one it became. */
export const CarriedRun = Schema.Struct({ from: RunId, to: RunId });
export type CarriedRun = typeof CarriedRun.Type;

/** A child of the thread moved. */
export const ChildMoved = Schema.Struct({
  type: Schema.Literal("child"),
  from: FamilyThread,
  to: Schema.Struct({ ...FamilyThread.fields, label: Schema.String }),
});
export type ChildMoved = typeof ChildMoved.Type;

/** What a thread's record of its family can change to, under that thread's own lock. */
export const FamilyChange = Schema.Union([
  ParentMoved,
  /** `unproven`: this machine has no link to ask the new place whether the child came there. */
  Schema.Struct({
    ...ChildMoved.fields,
    unproven: Schema.optionalKey(Schema.Boolean),
    /** The runs at the new place of tasks that waited in the child. */
    runs: Schema.optionalKey(Schema.Array(Schema.Struct({ taskId: NodeId, runId: RunId }))),
  }),
  /** The answer, once there is one, for the child that is said to be there. */
  Schema.Struct({
    type: Schema.Literal("origin"),
    child: FamilyThread,
    isTrue: Schema.Boolean,
  }),
  /** The copy a move left behind has no family any more. */
  Schema.Struct({ type: Schema.Literal("detach") }),
  Schema.Struct({
    type: Schema.Literal("waits"),
    waits: Schema.Array(Schema.Struct({ child: FamilyThread, wait: Schema.NullOr(FamilyWait) })),
  }),
]);
export type FamilyChange = typeof FamilyChange.Type;

/** How a task went that the moved parent's old copy still follows for it. */
export const FamilyTaskReport = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
  result: Schema.String,
});
export type FamilyTaskReport = typeof FamilyTaskReport.Type;

/** From the copy a moved parent left behind, which goes on following the work it started. */
const TasksReported = Schema.Struct({
  type: Schema.Literal("tasks"),
  from: FamilyThread,
  reports: Schema.Array(FamilyTaskReport),
  questions: Schema.Array(
    Schema.Struct({
      taskId: NodeId,
      child: FamilyThread,
      requestIds: Schema.Array(RuntimeRequestId),
    }),
  ),
  waits: Schema.Array(Schema.Struct({ child: FamilyThread, wait: Schema.NullOr(FamilyWait) })),
});

/** A thread right under another one, as a machine knows it from its own records. */
export const FamilyMember = Schema.Struct({
  ...FamilyThread.fields,
  parent: FamilyThread,
  /** Empty when that machine does not know it. So is `machine`. */
  title: Schema.String,
  machine: Schema.String,
  isLead: Schema.Boolean,
});
export type FamilyMember = typeof FamilyMember.Type;

/** Where these threads came from and went to. */
const WhereAsked = Schema.Struct({
  type: Schema.Literal("where"),
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(500)),
  /** Also the threads right under these. Older versions leave the question unanswered. */
  under: Schema.optionalKey(Schema.Array(FamilyThread).check(Schema.isMaxLength(500))),
});

/** The user wrote to a thread under this lead. Older versions refuse it. */
const Said = Schema.Struct({ type: Schema.Literal("said"), said: SaidToThread });

/** `threadId` is the thread to change. Only `where` has none. */
export const ThreadFamilyInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  change: Schema.Union([ParentMoved, ChildMoved, TasksReported, WhereAsked, Said]),
});
export type ThreadFamilyInput = typeof ThreadFamilyInput.Type;

/** What a machine knows of the moves of a thread it has or had. */
export const FamilyTrace = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  from: Schema.optionalKey(FamilyThread),
  to: Schema.optionalKey(Schema.Struct({ ...FamilyThread.fields, label: Schema.String })),
  /** The move it is in the middle of. Its new id follows from these. */
  leaving: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, handoffId: Schema.String }),
  ),
  /** What came with it from `from`. Older versions leave it out. */
  carried: Schema.optionalKey(Schema.Array(CarriedRun)),
  /** Turns stopped for a move, and the runs that go on with them. Older versions leave it out. */
  cut: Schema.optionalKey(Schema.Array(CarriedRun)),
});
export type FamilyTrace = typeof FamilyTrace.Type;

export const ThreadFamilyResult = Schema.Struct({
  state: Schema.Literals(["applied", "working", "moving", "refused"]),
  /** Set when a machine further on is what it waits for. */
  wait: Schema.optionalKey(FamilyWait),
  /** Tasks the moved parent still waits for, and those it cancelled that may still run. */
  open: Schema.optionalKey(Schema.Array(NodeId)),
  cancelled: Schema.optionalKey(Schema.Array(NodeId)),
  /** The answer to `where`, without the threads that are not there. */
  traces: Schema.optionalKey(Schema.Array(FamilyTrace)),
  under: Schema.optionalKey(Schema.Array(FamilyMember)),
  /** Where the asked thread itself went, when it had left before the change came. */
  moved: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        to: Schema.Struct({
          ...FamilyThread.fields,
          label: Schema.String,
          title: Schema.String,
        }),
      }),
    ),
  ),
});
export type ThreadFamilyResult = typeof ThreadFamilyResult.Type;
