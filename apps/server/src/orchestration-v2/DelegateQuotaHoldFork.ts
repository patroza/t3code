import {
  CommandId,
  IsoDateTime,
  MessageId,
  type NodeId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { OrchestrationV2QuotaHold } from "@t3tools/contracts/quotaHoldFork";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import type { LaunchSlot } from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import { LONG_HOLD_NOTIFY_MS, QUOTA_HOLD_MESSAGE_PREFIX } from "./LeadReportsFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Short waits (normal starts or refills seconds away) stay silent. */
export const MIN_VISIBLE_HOLD_MS = 30_000;
/** Waits longer than this wake the delegating parent once so it can cancel and pick another account. */
export { LONG_HOLD_NOTIFY_MS };
/** Waits longer than this (e.g. weekly quota) or unknown resets warn the parent immediately that the account cannot take work. */
export const VERY_LONG_HOLD_MS = 6 * 60 * 60_000;

export function quotaHoldField(
  run: Pick<OrchestrationV2Run, "status" | "quotaHold"> | null | undefined,
): { readonly quotaHold?: OrchestrationV2QuotaHold } {
  return run?.status === "starting" && run.quotaHold !== undefined
    ? { quotaHold: run.quotaHold }
    : {};
}

function sameQuotaHold(
  left: OrchestrationV2QuotaHold | undefined,
  right: OrchestrationV2QuotaHold | undefined,
): boolean {
  return (
    left?.account === right?.account &&
    left?.resetAt === right?.resetAt &&
    left?.model === right?.model
  );
}

interface PendingQuotaHoldState {
  readonly model?: string | Pick<ServerProviderUsageWindow, "id" | "modelIds">;
  readonly probeUntil?: number;
  readonly candidateUntil?: number;
  readonly reset: number;
}

interface PendingQuotaJob {
  readonly instanceId: ProviderInstanceId;
  readonly model: string | undefined;
  readonly slot: LaunchSlot;
}

interface PendingQuotaAccount {
  readonly login?: { readonly auth: ServerProvider["auth"] };
  readonly quota?: PendingQuotaHoldState;
  readonly modelResets: ReadonlyMap<string, PendingQuotaHoldState>;
  readonly pending: ReadonlySet<PendingQuotaJob>;
}

const lastReportedHold = new WeakMap<PendingQuotaJob, OrchestrationV2QuotaHold | undefined>();
const clearedHold = new WeakSet<PendingQuotaJob>();

function matchingModelResetMs(
  modelResets: ReadonlyMap<string, PendingQuotaHoldState>,
  model: string | undefined,
  now: number,
): number {
  if (!model || !modelResets.size) return 0;
  let maxReset = 0;
  const direct = modelResets.get(model);
  if (direct && direct.reset > now) maxReset = Math.max(maxReset, direct.reset);
  for (const hold of modelResets.values()) {
    if (hold.reset <= now) continue;
    if (
      typeof hold.model === "object" &&
      (hold.model.modelIds?.includes(model) ?? windowLimitsModel(hold.model, model))
    ) {
      maxReset = Math.max(maxReset, hold.reset);
    }
  }
  return maxReset;
}

export function computePendingQuotaHold(input: {
  readonly account: Pick<PendingQuotaAccount, "quota" | "modelResets">;
  readonly model: string | undefined;
  readonly now: number;
  readonly accountLabel: string;
}): OrchestrationV2QuotaHold | undefined {
  const { account, model, now, accountLabel } = input;
  const label = accountLabel.trim();
  if (!label) return undefined;

  const accountResetMs = account.quota && account.quota.reset > now ? account.quota.reset : 0;
  const modelResetMs = matchingModelResetMs(account.modelResets, model, now);
  const effectiveResetMs = Math.max(accountResetMs, modelResetMs);

  if (effectiveResetMs > now) {
    if (effectiveResetMs - now <= MIN_VISIBLE_HOLD_MS) return undefined;
    const modelOnly = accountResetMs <= now && model !== undefined && model.trim().length > 0;
    return {
      account: TrimmedNonEmptyString.make(label),
      resetAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(effectiveResetMs))),
      ...(modelOnly ? { model: TrimmedNonEmptyString.make(model.trim()) } : {}),
    };
  }

  return undefined;
}

export const resolveQuotaHoldAccountLabel = Effect.fn(
  "DelegateQuotaHoldFork.resolveQuotaHoldAccountLabel",
)(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly auth?: ServerProvider["auth"] | undefined;
  readonly instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly providers?: ProviderRegistry.ProviderRegistry["Service"] | undefined;
}) {
  const providerList = input.providers
    ? yield* input.providers.getProviders.pipe(Effect.orElseSucceed(() => []))
    : [];
  const listed = providerList.find((candidate) => candidate.instanceId === input.instanceId);
  const instance =
    listed !== undefined
      ? undefined
      : yield* input.instances.getInstance(input.instanceId).pipe(Effect.orElseSucceed(() => null));
  const snapshot =
    listed ??
    (instance ? yield* instance.snapshot.getSnapshot.pipe(Effect.orElseSucceed(() => null)) : null);
  const auth = input.auth ?? snapshot?.auth;
  return (
    snapshot?.displayName?.trim() ||
    auth?.label?.trim() ||
    auth?.email?.trim() ||
    (snapshot ? PROVIDER_DISPLAY_NAMES[snapshot.driver] : undefined) ||
    input.instanceId
  );
});

export const syncPendingQuotaHolds = Effect.fn("DelegateQuotaHoldFork.syncPendingQuotaHolds")(
  function* (
    accounts: ReadonlyMap<string, PendingQuotaAccount>,
    now: number,
    resolveLabel: (
      instanceId: ProviderInstanceId,
      auth?: ServerProvider["auth"],
    ) => Effect.Effect<string>,
  ) {
    const labelCache = new Map<ProviderInstanceId, string>();
    for (const account of accounts.values()) {
      for (const job of account.pending) {
        if (!job.slot.onQuotaHold) continue;
        const mightBeHeld =
          (account.quota !== undefined && account.quota.reset > now) ||
          account.modelResets.size > 0;
        let next: OrchestrationV2QuotaHold | undefined;
        if (mightBeHeld) {
          let label = labelCache.get(job.instanceId);
          if (label === undefined) {
            label = yield* resolveLabel(job.instanceId, account.login?.auth);
            labelCache.set(job.instanceId, label);
          }
          next = computePendingQuotaHold({
            account,
            model: job.model,
            now,
            accountLabel: label,
          });
        }
        const previous = lastReportedHold.get(job);
        if (sameQuotaHold(previous, next)) continue;
        if (next === undefined) lastReportedHold.delete(job);
        else {
          clearedHold.delete(job);
          lastReportedHold.set(job, next);
        }
        yield* job.slot.onQuotaHold(next).pipe(Effect.ignoreCause({ log: true }));
      }
    }
  },
);

export const clearPendingQuotaHold = (job: PendingQuotaJob): Effect.Effect<void> => {
  if (!job.slot.onQuotaHold) return Effect.void;
  if (clearedHold.has(job)) return Effect.void;
  clearedHold.add(job);
  lastReportedHold.delete(job);
  return job.slot.onQuotaHold(undefined).pipe(Effect.ignoreCause({ log: true }));
};

const syncRunQuotaHold = Effect.fn("DelegateQuotaHoldFork.syncRunQuotaHold")(function* (input: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly hold: OrchestrationV2QuotaHold | undefined;
}) {
  const run = yield* input.projectionStore
    .getRun(input.threadId, input.runId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!run || run.status !== "starting" || run.activeAttemptId !== input.attemptId) return;
  if (sameQuotaHold(run.quotaHold, input.hold)) return;
  const { quotaHold: _previous, ...rest } = run;
  const updated: OrchestrationV2Run =
    input.hold === undefined ? rest : { ...rest, quotaHold: input.hold };
  const eventId = yield* input.idAllocator.allocate
    .event({ threadId: input.threadId })
    .pipe(Effect.orElseSucceed(() => null));
  if (eventId === null) return;
  const now = yield* DateTime.now;
  yield* input.eventSink
    .writeIfRunCurrent({
      threadId: input.threadId,
      runId: input.runId,
      activeAttemptId: input.attemptId,
      expectedStatus: "starting",
      events: [
        {
          id: eventId,
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: updated,
        },
      ],
    })
    .pipe(Effect.ignoreCause({ log: true }));
});

export function withQuotaHoldSlot(
  slot: LaunchSlot,
  deps: {
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
  },
): LaunchSlot {
  return {
    ...slot,
    onQuotaHold: (hold) => syncRunQuotaHold({ ...deps, hold }),
  };
}

export function formatHoldDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return minutes === 0 ? `${totalHours}h` : `${totalHours}h ${minutes}m`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

export function quotaHoldWakeMessage(input: {
  readonly taskId: NodeId;
  readonly hold: OrchestrationV2QuotaHold;
  readonly now: number;
}): { readonly text: string; readonly summary: string } | null {
  const { taskId, hold, now } = input;
  const isModelOnly = hold.model !== undefined;
  const targetStart = isModelOnly
    ? `model ${hold.model} (account ${hold.account})`
    : `account ${hold.account}`;
  const targetWait = isModelOnly
    ? `model ${hold.model} on account ${hold.account}`
    : `account ${hold.account}`;
  const alternative = isModelOnly ? "another model or account" : "another account";
  const summaryTarget = isModelOnly ? `${hold.model} on ${hold.account}` : hold.account;
  if (hold.resetAt === null) {
    return {
      text: `Delegated task ${taskId} cannot start on ${targetStart}: its quota is exhausted and the reset time is unknown. The thread is still held and can be cancelled with task_cancel if you want to choose ${alternative}.`,
      summary: `Delegated task waiting on ${summaryTarget} (reset time unknown)`,
    };
  }
  const resetMs = Date.parse(hold.resetAt);
  if (!Number.isFinite(resetMs)) return null;
  const waitMs = resetMs - now;
  if (waitMs <= LONG_HOLD_NOTIFY_MS) return null;
  const duration = formatHoldDuration(waitMs);
  if (waitMs > VERY_LONG_HOLD_MS) {
    return {
      text: `Delegated task ${taskId} cannot start on ${targetStart}: its quota is exhausted until ${hold.resetAt} (${duration}). The thread is still held and can be cancelled with task_cancel if you want to choose ${alternative}.`,
      summary: `Delegated task waiting on ${summaryTarget} until ${hold.resetAt}`,
    };
  }
  return {
    text: `Delegated task ${taskId} is waiting for ${targetWait}, which is out of quota until ${hold.resetAt} (${duration}). The thread is still held and will start automatically at refill, or you can cancel it with task_cancel and choose ${alternative}.`,
    summary: `Delegated task waiting on ${summaryTarget} until ${hold.resetAt}`,
  };
}

function quotaHoldCommandId(parentThreadId: ThreadId, runKey: string) {
  return CommandId.make(`server:delegated-quota-hold:${parentThreadId}:${runKey}`);
}

function quotaHoldMessageId(parentThreadId: ThreadId, runKey: string) {
  return MessageId.make(`${QUOTA_HOLD_MESSAGE_PREFIX}${parentThreadId}:${runKey}`);
}

type QuotaHoldDispatch<E> = (
  command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
) => Effect.Effect<unknown, E>;

export const notifyParentOfQuotaHold = Effect.fn("DelegateQuotaHoldFork.notifyParentOfQuotaHold")(
  function* <E>(input: {
    readonly dispatch: QuotaHoldDispatch<E>;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly childThreadId: ThreadId | null;
    readonly runKey: string;
    readonly hold: OrchestrationV2QuotaHold;
    readonly now?: number | undefined;
  }) {
    const now = input.now ?? (yield* Clock.currentTimeMillis);
    const wake = quotaHoldWakeMessage({ taskId: input.taskId, hold: input.hold, now });
    if (wake === null) {
      yield* cancelQueuedQuotaHoldWake({
        dispatch: input.dispatch,
        projections: input.projections,
        parentThreadId: input.parentThreadId,
        runKey: input.runKey,
      });
      return;
    }
    const parent = yield* input.projections
      .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
      .pipe(Effect.orElseSucceed(() => null));
    if (parent === null || parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) {
      return;
    }
    const task = parent.subagents.find(
      (candidate) => candidate.id === input.taskId && candidate.origin === "app_owned",
    );
    if (
      task === undefined ||
      task.completionDelivery?.state === "disposed" ||
      ["completed", "failed", "cancelled", "interrupted"].includes(task.status)
    ) {
      return;
    }
    yield* input
      .dispatch({
        type: "message.dispatch",
        commandId: quotaHoldCommandId(input.parentThreadId, input.runKey),
        threadId: input.parentThreadId,
        messageId: quotaHoldMessageId(input.parentThreadId, input.runKey),
        text: wake.text,
        notification: {
          source: {
            kind: "subagent",
            ...(input.childThreadId === null ? {} : { childThreadId: input.childThreadId }),
          },
          outcome: "updated",
          summary: wake.summary,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a quota-held delegated task failed", {
            parentThreadId: input.parentThreadId,
            taskId: input.taskId,
            cause,
          }),
        ),
      );
  },
);

const cancelQueuedQuotaHoldWake = Effect.fn("DelegateQuotaHoldFork.cancelQueuedQuotaHoldWake")(
  function* <E>(input: {
    readonly dispatch: QuotaHoldDispatch<E>;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly parentThreadId: ThreadId;
    readonly runKey: string;
  }) {
    const parent = yield* input.projections
      .getThreadRecords(input.parentThreadId, ["runs"], { runStatuses: ["queued"] })
      .pipe(Effect.orElseSucceed(() => null));
    if (parent === null) return;
    const messageId = quotaHoldMessageId(input.parentThreadId, input.runKey);
    const queued = parent.runs.find(
      (run) => run.status === "queued" && run.userMessageId === messageId,
    );
    if (queued === undefined) return;
    yield* input
      .dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(
          `server:delegated-quota-hold-cancel:${input.parentThreadId}:${input.runKey}`,
        ),
        threadId: input.parentThreadId,
        runId: queued.id,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("cancelling a delegated quota hold wake failed", {
            parentThreadId: input.parentThreadId,
            runKey: input.runKey,
            cause,
          }),
        ),
      );
  },
);

const handleQuotaHoldRunEvent = Effect.fn("DelegateQuotaHoldFork.handleQuotaHoldRunEvent")(
  function* (
    engine: Pick<Orchestrator.OrchestratorV2["Service"], "dispatch">,
    projections: ProjectionStore.ProjectionStoreV2["Service"],
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type !== "run.updated") return;
    const child = yield* projections
      .getThread(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const parentThreadId = child?.lineage.parentThreadId ?? null;
    if (child === null || parentThreadId === null) return;
    const run = event.payload;
    const taskId =
      run.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    if (taskId === undefined) return;
    if (run.status === "starting" && run.quotaHold !== undefined) {
      yield* notifyParentOfQuotaHold({
        dispatch: engine.dispatch,
        projections,
        parentThreadId,
        taskId,
        childThreadId: child.id,
        runKey: run.id,
        hold: run.quotaHold,
      });
    } else {
      yield* cancelQueuedQuotaHoldWake({
        dispatch: engine.dispatch,
        projections,
        parentThreadId,
        runKey: run.id,
      });
    }
  },
);

export const syncRemoteQuotaHold = Effect.fn("DelegateQuotaHoldFork.syncRemoteQuotaHold")(
  function* <E>(input: {
    readonly dispatch: QuotaHoldDispatch<E>;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly runKey: string;
    readonly status: string;
    readonly quotaHold: OrchestrationV2QuotaHold | undefined;
  }) {
    if (input.status === "starting" && input.quotaHold !== undefined) {
      yield* notifyParentOfQuotaHold({
        dispatch: input.dispatch,
        projections: input.projections,
        parentThreadId: input.parentThreadId,
        taskId: input.taskId,
        childThreadId: null,
        runKey: input.runKey,
        hold: input.quotaHold,
      });
    } else {
      yield* cancelQueuedQuotaHoldWake({
        dispatch: input.dispatch,
        projections: input.projections,
        parentThreadId: input.parentThreadId,
        runKey: input.runKey,
      });
    }
  },
);

export const clearRemoteQuotaHold = Effect.fn("DelegateQuotaHoldFork.clearRemoteQuotaHold")(
  function* <E>(input: {
    readonly dispatch: QuotaHoldDispatch<E>;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly runKeys: ReadonlySet<string>;
  }) {
    const keys = new Set(input.runKeys);
    const parent = yield* input.projections
      .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
      .pipe(Effect.orElseSucceed(() => null));
    const remote = parent?.subagents[0]?.remoteChild;
    if (remote !== undefined) {
      keys.add(`${remote.threadId}:${remote.runId ?? input.taskId}`);
    }
    for (const runKey of keys) {
      yield* cancelQueuedQuotaHoldWake({
        dispatch: input.dispatch,
        projections: input.projections,
        parentThreadId: input.parentThreadId,
        runKey,
      });
    }
  },
);

export const layerReactor: Layer.Layer<
  never,
  never,
  Orchestrator.OrchestratorV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        event.type !== "run.updated"
          ? Effect.void
          : projections.getThread(event.threadId).pipe(
              Effect.orElseSucceed(() => null),
              Effect.flatMap((child) =>
                child?.lineage.parentThreadId == null
                  ? Effect.void
                  : parentReactions.run(
                      child.lineage.parentThreadId,
                      handleQuotaHoldRunEvent(engine, projections, event),
                    ),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("handling delegated quota hold event failed", {
                  threadId: event.threadId,
                  cause,
                }),
              ),
            ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated quota hold event stream failed", { cause }),
        ),
      ),
    );
  }),
);
