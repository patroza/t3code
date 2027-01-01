/**
 * Fork: questions the user put away until later. A thread's row leaves them out of what it asks,
 * so every list, count and status agrees, and names them beside it for the Snoozed area.
 */
import type {
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SNOOZE_PRESETS, type SnoozePresetSetting } from "@t3tools/contracts/settings";
import {
  isSnoozeTellMessageId,
  openSummary,
  parseSnoozeTellUntil,
  splitSnoozed,
} from "@t3tools/shared/questionSnooze";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, type Msg } from "gt-i18n";

import type { CardAnswerState } from "./cardAnswerState.ts";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  type SnoozePresetOptions,
  snoozePresetId,
} from "./threadSettled.ts";

type Row = OrchestrationV2ThreadShell & {
  /** Kept on the row itself, because other hooks copy it. */
  readonly snoozedRequest?: OrchestrationV2PendingRuntimeRequestSummary;
};

/** Timers stop while a device sleeps, so a long one is looked at again. */
const LOOK_AGAIN_MS = 60_000;

const isOverAtom = Atom.family((untilMs: number) =>
  Atom.make((get): boolean => {
    // oxlint-disable-next-line effecttsgo/global-date -- compared with a time the user chose
    const left = untilMs - Date.now();
    if (left <= 0) return true;
    // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable before its next deadline
    const timer = setTimeout(() => get.refreshSelf(), Math.min(left, LOOK_AGAIN_MS));
    get.addFinalizer(() => clearTimeout(timer));
    return false;
  }),
);

const shownRows = new WeakMap<Row, { readonly key: string; readonly row: Row }>();

/** threadLifecycle.ts's hook, after the answers given on this device. */
export function withSnoozedQuestions(
  get: Atom.AtomContext,
  snapshot: OrchestrationV2ShellSnapshot,
  { refused }: CardAnswerState,
): OrchestrationV2ShellSnapshot {
  let changed = false;
  const threads = snapshot.threads.map((thread): Row => {
    // An answer that did not count needs the user now, however long the question was put away.
    const split = splitSnoozed(thread, (until, id) => refused.has(id) || get(isOverAtom(until)));
    if (split === null) return thread;
    changed = true;
    const key = JSON.stringify(split.snoozed.open?.map(({ id }) => id));
    // Lists compare rows by identity, so the same one comes back until something changes.
    const before = shownRows.get(thread);
    if (before?.key === key) return before.row;
    const row = { ...thread, pendingRuntimeRequest: split.awake, snoozedRequest: split.snoozed };
    shownRows.set(thread, { key, row });
    return row;
  });
  return changed ? { ...snapshot, threads } : snapshot;
}

export const snoozedRequestOf = (
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2PendingRuntimeRequestSummary | null => (thread as Row).snoozedRequest ?? null;

/** What the row lists as open, put away or not. */
export function everyRequestOf(
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  const snoozed = snoozedRequestOf(thread)?.open;
  return snoozed === undefined
    ? thread.pendingRuntimeRequest
    : openSummary([...(thread.pendingRuntimeRequest?.open ?? []), ...snoozed]);
}

const snoozedRows = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();

/** The row as if it asked only what was put away. Null when nothing was. */
export function snoozedRow(thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell | null {
  const snoozed = snoozedRequestOf(thread);
  if (snoozed === null) return null;
  const known = snoozedRows.get(thread);
  if (known !== undefined) return known;
  const row = { ...thread, pendingRuntimeRequest: snoozed };
  snoozedRows.set(thread, row);
  return row;
}

export const snoozedCount = (thread: OrchestrationV2ThreadShell): number =>
  snoozedRequestOf(thread)?.open?.length ?? 0;

export const snoozedLabel = (count: number): Msg | string => msg`${{ count }} snoozed`;

/** Whether the list of what needs the user shows what was put away. */
export const snoozedShownAtom = Atom.make(false).pipe(Atom.keepAlive);

const SHORT_SNOOZES: ReadonlyArray<SnoozePresetSetting> = [5, 15, 30].map((minutes) => ({
  kind: "after",
  minutes,
}));
const shortSnoozeIds = new Set(SHORT_SNOOZES.map(snoozePresetId));

/** The choices for a question: a few short ones, then those of snoozing a thread. */
export function questionSnoozes(now: Date, options: SnoozePresetOptions, resolve: M) {
  const others = (options.presets ?? DEFAULT_SNOOZE_PRESETS).filter(
    (setting) => !shortSnoozeIds.has(snoozePresetId(setting)),
  );
  const shown = [
    ...resolveSnoozePresets(now, { ...options, presets: SHORT_SNOOZES }, resolve).filter(({ id }) =>
      shortSnoozeIds.has(id),
    ),
    ...resolveSnoozePresets(now, { ...options, presets: others }, resolve),
  ];
  const presets = [...SHORT_SNOOZES, ...others];
  return shown.map(({ id, label, whenLabel }) => ({
    id,
    title: label,
    subtitle: whenLabel,
    /** Counts from now, not from when the menu was drawn. Undefined once a set time has passed. */
    pick: () =>
      // oxlint-disable-next-line effecttsgo/global-date -- the moment of the user's choice
      pickSnoozePreset({ ...options, id, shown, now: new Date(), presets, resolve })?.snoozedUntil,
  }));
}

const formatLocalSnoozeTime = (untilIso: string): string => {
  const untilMs = DateTime.toEpochMillis(DateTime.makeUnsafe(untilIso));
  // oxlint-disable-next-line effecttsgo/global-date -- local day comparison for display only
  const now = new Date();
  // oxlint-disable-next-line effecttsgo/global-date -- local day comparison for display only
  const target = new Date(untilMs);
  const sameDay =
    now.getFullYear() === target.getFullYear() &&
    now.getMonth() === target.getMonth() &&
    now.getDate() === target.getDate();
  return new Intl.DateTimeFormat(
    undefined,
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  ).format(untilMs);
};

/** Replaces the raw agent-facing snooze-tell text with a short translated local-time notice. */
export function withSnoozeTellNotice<T extends { readonly text: string }>(
  messageId: string | undefined,
  presentation: T,
  m: M,
): T {
  if (!isSnoozeTellMessageId(messageId)) return presentation;
  const parsed = parseSnoozeTellUntil(presentation.text);
  if (parsed === null) return presentation;
  const text =
    parsed.kind === "indefinite"
      ? m(msg("You postponed this question. The thread goes on without it."))
      : m(
          msg`You postponed this question until ${{ time: formatLocalSnoozeTime(parsed.untilIso) }}. The thread goes on without it.`,
        );
  return { ...presentation, text };
}
