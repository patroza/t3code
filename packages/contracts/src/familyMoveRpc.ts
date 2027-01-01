/** Fork: moving a thread together with the threads under it. Merged into `WsRpcGroup`. */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "./baseSchemas.ts";
import { FamilyMember, FamilyThread } from "./familyLinksFork.ts";
import { ThreadMoveLeaves } from "./threadMoveFork.ts";

export const FAMILY_MOVE_WS_METHODS = {
  inspect: "familyMove.inspect",
  start: "familyMove.start",
  stop: "familyMove.stop",
  stopTurns: "familyMove.stopTurns",
  retry: "familyMove.retry",
  subscribe: "familyMove.subscribe",
} as const;

const MAX_THREADS = 2_000;
const JobId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

/** What the user picked: the thread alone, what is under it on its machine, everywhere, or a list. */
export const FamilyMoveChoice = Schema.Literals(["thread", "machine", "everywhere", "own"]);
export type FamilyMoveChoice = typeof FamilyMoveChoice.Type;

/** Why a thread cannot go to a machine. Each app says it in the user's language. */
export const FamilyMoveObstacle = Schema.Struct({
  code: Schema.Literals([
    "archived",
    "folder",
    "limited",
    "link-expired",
    "missing",
    "moved",
    "moving",
    "not-linked",
    "offline",
    "read-only",
    "other",
  ]),
  /** For `moved`, the machine it is on. For `other`, the reason as this server knows it. */
  detail: Schema.optionalKey(Schema.String),
});
export type FamilyMoveObstacle = typeof FamilyMoveObstacle.Type;

/** What is under a thread on other machines, also below threads there. */
export const FamilyMoveElsewhere = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      ...FamilyMember.fields,
      /** This machine has a link to it, over which it hears where its parent went. */
      linked: Schema.Boolean,
    }),
  ),
  /** Machines that were asked. What they do not name is not under it any more. */
  answered: Schema.Array(EnvironmentId),
  /** Machines that could not be asked, so threads there may be missing. */
  unasked: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, machine: Schema.String })),
});
export type FamilyMoveElsewhere = typeof FamilyMoveElsewhere.Type;

export const FamilyMoveInspected = Schema.Struct({
  threadId: ThreadId,
  /** Threads of one project share the choice of a project there. */
  projectId: ProjectId,
  obstacle: Schema.NullOr(FamilyMoveObstacle),
  /** No single project there has its repository, so the user picks or adds one. */
  needsProject: Schema.optionalKey(Schema.Boolean),
  leaves: Schema.optionalKey(ThreadMoveLeaves),
  /** Not with `leaves`, which is asked beside it. Older versions leave it out. */
  elsewhere: Schema.optionalKey(FamilyMoveElsewhere),
});
export type FamilyMoveInspected = typeof FamilyMoveInspected.Type;

/** The whole tree as the user saw it at the start, on every machine and also what stays. */
export const FamilyMovePlanThread = Schema.Struct({
  ...FamilyThread.fields,
  title: Schema.String,
  machine: Schema.String,
  parent: Schema.NullOr(FamilyThread),
  /** What the thread itself says of its parent (`familyPointer`), to notice a change. */
  pointer: Schema.String,
  isLead: Schema.Boolean,
  moves: Schema.Boolean,
  /** Only an old record says that it is under its parent. Its own machine did not answer. */
  unconfirmed: Schema.optionalKey(Schema.Boolean),
  projectId: Schema.optionalKey(ProjectId),
  /** The agent's request this move answers. */
  turnItemId: Schema.optionalKey(TurnItemId),
});
export type FamilyMovePlanThread = typeof FamilyMovePlanThread.Type;

export const FamilyMovePlan = Schema.Struct({
  id: JobId,
  root: FamilyThread,
  destination: Schema.Struct({ environmentId: EnvironmentId, label: Schema.String }),
  choice: FamilyMoveChoice,
  threads: Schema.Array(FamilyMovePlanThread).check(Schema.isMaxLength(MAX_THREADS)),
});
export type FamilyMovePlan = typeof FamilyMovePlan.Type;

export const FamilyMoveThreadState = Schema.Struct({
  threadId: ThreadId,
  state: Schema.Literals([
    /**
     * In a job that `pauses`, it is quiet and waits for the others. Else, or while the machine it
     * goes to does not answer, it works as before.
     */
    "waiting",
    /** It still works. New messages to it wait and move with it. */
    "finishing",
    "moving",
    "moved",
    "failed",
    /** It stays because the user stopped the move, or kept this one here. */
    "stopped",
    /** It was moved or deleted by other means before its turn came. */
    "gone",
  ]),
  /** Its turn is over or has come, and only this keeps it. */
  waitsFor: Schema.optionalKey(Schema.Literal("subagents")),
  /** Where it is now, once it moved. */
  to: Schema.optionalKey(FamilyThread),
  error: Schema.optionalKey(Schema.String),
  /** It was sent and nobody answered yet, so it may be there already. */
  mayBeThere: Schema.optionalKey(Schema.Boolean),
});
export type FamilyMoveThreadState = typeof FamilyMoveThreadState.Type;

/** One machine's part of a family move: the threads that were on it. */
export const FamilyMoveJob = Schema.Struct({
  plan: FamilyMovePlan,
  startedAt: Schema.String,
  /** The destination does not answer. It goes on by itself. */
  paused: Schema.Boolean,
  /**
   * All of its threads finish their turns and start no other before the first one leaves, and
   * `stopTurns` ends those turns. Older versions leave it out.
   */
  pauses: Schema.optionalKey(Schema.Boolean),
  threads: Schema.Array(FamilyMoveThreadState),
});
export type FamilyMoveJob = typeof FamilyMoveJob.Type;

export class FamilyMoveError extends Schema.TaggedError<FamilyMoveError>()("FamilyMoveError", {
  /** `changed`: the tree is not the one the user saw, so nothing began. */
  reason: Schema.Literals(["changed", "refused", "failed"]),
  message: Schema.String,
  threadIds: Schema.optionalKey(Schema.Array(ThreadId)),
}) {}

const error = Schema.Union([FamilyMoveError, EnvironmentAuthorizationError]);

export const FamilyMoveRpcGroup = RpcGroup.make(
  Rpc.make(FAMILY_MOVE_WS_METHODS.inspect, {
    payload: Schema.Struct({
      destination: EnvironmentId,
      threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_THREADS)),
      /** Also what each would leave behind, which takes longer. */
      leaves: Schema.Boolean,
    }),
    success: Schema.Array(FamilyMoveInspected),
    error,
  }),
  /** Starts this machine's part. Sent again with the same id, it changes nothing. */
  Rpc.make(FAMILY_MOVE_WS_METHODS.start, {
    payload: Schema.Struct({
      plan: FamilyMovePlan,
      /** Only checks, so that no machine begins when another one refuses. */
      check: Schema.Boolean,
    }),
    success: Schema.Struct({}),
    error,
  }),
  /** What has not begun stays. What has moved stays moved. */
  Rpc.make(FAMILY_MOVE_WS_METHODS.stop, {
    payload: Schema.Struct({ id: JobId }),
    success: Schema.Struct({}),
    error,
  }),
  /** Ends the turns the move waits for. Their agents go on after it. Only a user asks for this. */
  Rpc.make(FAMILY_MOVE_WS_METHODS.stopTurns, {
    payload: Schema.Struct({ id: JobId }),
    success: Schema.Struct({}),
    error,
  }),
  Rpc.make(FAMILY_MOVE_WS_METHODS.retry, {
    payload: Schema.Struct({ id: JobId, threadId: ThreadId }),
    success: Schema.Struct({}),
    error,
  }),
  /** This machine's parts of family moves, now and after each change. */
  Rpc.make(FAMILY_MOVE_WS_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: Schema.Array(FamilyMoveJob),
    error,
    stream: true,
  }),
);

/** Spread into the server's `RPC_REQUIRED_SCOPES`. */
export const FAMILY_MOVE_RPC_SCOPES = {
  [FAMILY_MOVE_WS_METHODS.inspect]: AuthOrchestrationReadScope,
  [FAMILY_MOVE_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
} as const;

/** Spread into `CLIENT_GUARDED_RPC_SCOPES`, which the server's required scopes include. */
export const FAMILY_MOVE_GUARDED_RPC_SCOPES = {
  [FAMILY_MOVE_WS_METHODS.start]: AuthOrchestrationOperateScope,
  [FAMILY_MOVE_WS_METHODS.stop]: AuthOrchestrationOperateScope,
  [FAMILY_MOVE_WS_METHODS.stopTurns]: AuthOrchestrationOperateScope,
  [FAMILY_MOVE_WS_METHODS.retry]: AuthOrchestrationOperateScope,
} as const;
