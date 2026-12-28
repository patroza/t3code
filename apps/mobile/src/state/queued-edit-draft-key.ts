import { cardAnswerDraftKey } from "@t3tools/client-runtime/state/card-answer-box";

/** Keep edit keys separate to preserve original drafts. */
const QUEUED_EDIT_DRAFT_MARKER = "~queued-edit~";

const editDraftKey = (threadKey: string, runId: string) =>
  `${threadKey}${QUEUED_EDIT_DRAFT_MARKER}${runId}`;

export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return cardAnswerDraftKey(runId, editDraftKey) ?? editDraftKey(threadKey, runId);
}

export function isQueuedEditDraftKey(draftKey: string): boolean {
  return draftKey.includes(QUEUED_EDIT_DRAFT_MARKER);
}
