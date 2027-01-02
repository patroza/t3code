/** Fork: what a client shows while a lead writes its handover note and starts fresh. */
import { LEAD_FRESH_MESSAGE_PREFIX, LEAD_NOTE_MESSAGE_PREFIX } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import { type Msg, msg } from "gt-i18n";

import type { ThreadStructure } from "./models.ts";

export type LeadFreshStart =
  | { readonly kind: "writing" }
  | { readonly kind: "starting" }
  | { readonly kind: "started"; readonly at: number };

export interface LeadFreshRuns {
  /** The hidden turn that runs now. */
  readonly live: "writing" | "starting" | null;
  /** When the last fresh start ended. */
  readonly startedAt: number | null;
}

const LIVE = new Set(["preparing", "starting", "running", "waiting"]);

export function selectLeadFreshRuns(
  structure: Pick<ThreadStructure, "runs"> | null,
): LeadFreshRuns {
  let live: LeadFreshRuns["live"] = null;
  let startedAt: number | null = null;
  for (const { userMessageId, status, completedAt } of structure?.runs ?? []) {
    const starts = userMessageId.startsWith(LEAD_FRESH_MESSAGE_PREFIX);
    if (!starts && !userMessageId.startsWith(LEAD_NOTE_MESSAGE_PREFIX)) continue;
    if (LIVE.has(status)) live = starts ? "starting" : "writing";
    if (starts && status === "completed" && completedAt !== null) {
      startedAt = Math.max(startedAt ?? 0, DateTime.toEpochMillis(completedAt));
    }
  }
  return { live, startedAt };
}

const SHOWN_FOR_MS = 5 * 60_000;
/** A long history takes several rounds, each a few seconds after the one before. */
const NEXT_ROUND_MS = 15_000;

export function leadFreshStartAt(
  { live, startedAt }: LeadFreshRuns,
  now: number,
): { readonly shown: LeadFreshStart | null; readonly checkAt: number | null } {
  if (live !== null) return { shown: { kind: live }, checkAt: null };
  if (startedAt === null || now >= startedAt + SHOWN_FOR_MS) return { shown: null, checkAt: null };
  if (now < startedAt + NEXT_ROUND_MS) {
    return { shown: { kind: "starting" }, checkAt: startedAt + NEXT_ROUND_MS };
  }
  return { shown: { kind: "started", at: startedAt }, checkAt: startedAt + SHOWN_FOR_MS };
}

export const leadFreshStartLabel = (
  shown: LeadFreshStart,
  formatTime: (at: number) => string,
): Msg | string => {
  switch (shown.kind) {
    case "writing":
      return msg("Writing a handover note before starting fresh. You can keep writing.");
    case "starting":
      return msg("Starting fresh with the handover note");
    case "started":
      return msg`Started fresh at ${{ time: formatTime(shown.at) }}`;
  }
};

/** For a lead that may start fresh but has not yet. */
export const LEAD_STARTS_FRESH_LATER = msg("Starts fresh later, once this conversation is long");
