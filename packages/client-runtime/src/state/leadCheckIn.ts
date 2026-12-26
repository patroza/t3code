/**
 * Fork: a lead's check-ins, which are one scheduled task of the user's on that lead. Whether one
 * that is due goes out is the server's to say; see leadCheckInFork.ts there.
 */
import { CommandId, type EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2CreationSource,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ScheduledTask, ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import { checkInTaskId, isTimeZoneTag, timeZoneTag } from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseThreadKey } from "./entities.ts";
import { createEnvironmentRpcCommand, runAtomCommand } from "./runtime.ts";

const MINUTE = 60_000;

export interface LeadCheckInChoice {
  readonly id: string;
  readonly label: string;
  /** Null is off. */
  readonly everyMs: number | null;
  /** Null until the tasks have loaded. */
  readonly current: boolean | null;
}

const CHOICES: ReadonlyArray<Omit<LeadCheckInChoice, "current">> = [
  { id: "off", label: msg("Off"), everyMs: null },
  { id: "30m", label: msg("Every 30 minutes"), everyMs: 30 * MINUTE },
  { id: "1h", label: msg("Every hour"), everyMs: 60 * MINUTE },
  { id: "4h", label: msg("Every 4 hours"), everyMs: 4 * 60 * MINUTE },
  { id: "1d", label: msg("Every day"), everyMs: 24 * 60 * MINUTE },
];

/** How often the lead checks in now. A task can have another schedule from the settings. */
export const leadCheckInLabel = (choices: ReadonlyArray<LeadCheckInChoice>): string | Msg =>
  choices.find(({ current }) => current)?.label ??
  (choices.some(({ current }) => current === null) ? "" : msg("Custom schedule"));

export function createLeadCheckIns<R, E, TasksError>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly isLeadAtom: (key: string) => Atom.Atom<boolean>;
    readonly snapshotAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
    readonly scheduledTasksAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<ScheduledTaskListResult, TasksError>>;
  },
) {
  const taskOf = (list: ScheduledTaskListResult | null, ref: ScopedThreadRef) =>
    list?.tasks.find(({ id }) => id === checkInTaskId(ref.threadId));

  const isCurrent = (task: ScheduledTask | undefined, everyMs: number | null) =>
    task?.enabled !== true
      ? everyMs === null
      : task.schedule.type === "interval" && task.schedule.everyMs === everyMs;

  const choicesFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<LeadCheckInChoice> => {
      if (!get(input.isLeadAtom(key))) return [];
      const list = AsyncResult.getOrElse(
        get(input.scheduledTasksAtom(ref.environmentId)),
        () => null,
      );
      return CHOICES.map((choice) => ({
        ...choice,
        current: list === null ? null : isCurrent(taskOf(list, ref), choice.everyMs),
      }));
    });
  });

  const upsert = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:lead-check-in:upsert",
    tag: WS_METHODS.scheduledTasksUpsert,
  });
  const setEnabled = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:lead-check-in:set-enabled",
    tag: WS_METHODS.scheduledTasksSetEnabled,
  });
  const dispatch = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:lead-check-in:time-zone",
    tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  });

  /** Switches check-ins on, to another pace, or off. Null when there is nothing to do. */
  const setCheckIn = async (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    everyMs: number | null,
    creationSource: OrchestrationV2CreationSource,
    newId: () => string,
  ) => {
    const { environmentId, threadId } = ref;
    const shell = registry
      .get(input.snapshotAtom(environmentId))
      ?.threads.find(({ id }) => id === threadId);
    if (shell === undefined) return null;
    const id = ScheduledTaskId.make(checkInTaskId(threadId));
    // A menu can be used before the tasks have loaded, and a save must keep the user's own prompt.
    const list = await Effect.runPromise(
      AtomRegistry.getResult(registry, input.scheduledTasksAtom(environmentId)).pipe(
        Effect.orElseSucceed(() => null),
      ),
    );
    const task = taskOf(list, ref);
    if (everyMs === null) {
      if (list !== null && task?.enabled !== true) return null;
      return runAtomCommand(
        registry,
        setEnabled,
        { environmentId, input: { id, enabled: false } },
        { reportFailure: false },
      );
    }
    // The server keeps the user's night free, and its own clock can be in another zone.
    const zone = timeZoneTag(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const tags = shell.tags ?? [];
    for (const [tag, tagged] of [
      ...tags
        .filter((tag) => isTimeZoneTag(tag) && tag !== zone)
        .map((tag) => [tag, false] as const),
      ...(tags.includes(zone) ? [] : [[zone, true] as const]),
    ]) {
      const result = await runAtomCommand(
        registry,
        dispatch,
        {
          environmentId,
          input: {
            type: "thread.tag.set",
            commandId: CommandId.make(newId()),
            threadId,
            tag,
            tagged,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") return result;
    }
    return runAtomCommand(
      registry,
      upsert,
      {
        environmentId,
        input: {
          id,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server, which has one language
          title: task?.title ?? "Check-in",
          prompt: task?.prompt ?? "Check in.",
          enabled: true,
          schedule: { type: "interval", everyMs },
          projectId: shell.projectId,
          threadId,
          threadMode: "continue",
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: shell.modelSelection,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          createdBy: "user",
          creationSource,
        },
      },
      { reportFailure: false },
    );
  };

  return { choicesAtom: choicesFamily, setCheckIn };
}
