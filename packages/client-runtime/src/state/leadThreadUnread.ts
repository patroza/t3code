import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * Fork: whether a lead wrote to the user since they last looked. Its later turns can end without a
 * message (`latestRunQuiet`), and those must not take the mark off this one.
 */
export function leadSpokeUnseen(thread: {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<OrchestrationV2ThreadShell, "leadSpokeAt"> | undefined;
}): boolean {
  const spokeAt = thread.source?.leadSpokeAt;
  if (spokeAt == null || !thread.lastVisitedAt) return false;
  return DateTime.toEpochMillis(spokeAt) > Date.parse(thread.lastVisitedAt);
}

/**
 * Whether a lead is unread, or null when the usual rule decides. After a turn without a message only
 * what it wrote before counts: `lastResultAt` also names turns that said nothing.
 */
export function leadUnread(thread: {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?:
    | Pick<OrchestrationV2ThreadShell, "leadSpokeAt" | "leadSince" | "latestRunQuiet">
    | undefined;
}): boolean | null {
  if (leadSpokeUnseen(thread)) return true;
  const { source } = thread;
  return source?.latestRunQuiet === true && source.leadSince != null ? false : null;
}
