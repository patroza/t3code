/** Fork: the composer's drafts for answers to question cards, see client-runtime's cardAnswerBox.ts. */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type AnswerDrafts,
  cardAnswerRequest,
  isCardAnswerRunId,
  withoutFileChips,
} from "@t3tools/client-runtime/state/card-answer-box";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";

import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import {
  activeNavigationRouteAtom,
  goBackInActiveStack,
  routeUnderActive,
} from "../navigation/rootNavigation.ts";
import {
  clearDraftAttachments,
  draftAttachmentKeysAtom,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  composerDraftsAtom,
  queuedEditDraftKey,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
} from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";

const keyOf = (runId: RunId) => queuedEditDraftKey("", runId);

const read: AnswerDrafts["read"] = (runId) => {
  const { text, records } = readComposerDraft(keyOf(runId));
  return {
    text: projectComposerContextForProvider({ text: withoutFileChips(text), records }),
    files: readDraftAttachments(keyOf(runId)).map(({ name }) => name),
  };
};

export const answerDrafts: AnswerDrafts = {
  read,
  fieldHasText: true,
  isPreparing: (runId) => draftImportsPending(keyOf(runId)),
  setText: (runId, text) => setComposerDraftText(keyOf(runId), text),
  clear: (runId) => {
    clearComposerDraft(keyOf(runId));
    clearDraftAttachments(keyOf(runId), cardAnswerRequest(runId)!.thread.environmentId);
  },
  moveToMessage: (runId, box) => {
    const from = keyOf(runId);
    const to = scopedThreadKey(box);
    const answer = readComposerDraft(from);
    const unsent = readComposerDraft(to);
    const text = [unsent.text, answer.text].filter((part) => part.trim() !== "").join("\n\n");
    restoreComposerDraft(to, text, [...unsent.records, ...answer.records]);
    clearComposerDraft(from);
    moveDraftAttachments(from, to, box.environmentId);
  },
  // A transcript lands in the draft its thread's composer holds by then, which is no longer this one.
  stopVoice: (_runId, box) => void globalVoiceSession.cancel(scopedThreadKey(box)),
  runIds: () => {
    const keys = new Set([
      ...Object.keys(appAtomRegistry.get(composerDraftsAtom)),
      ...appAtomRegistry.get(draftAttachmentKeysAtom),
    ]);
    return [...keys].flatMap((key) => {
      const runId = key.slice(key.lastIndexOf("~") + 1);
      return isCardAnswerRunId(runId) ? [RunId.make(runId)] : [];
    });
  },
  upload: async (runId, environmentId, signal) => {
    const uploaded = await uploadAttachmentsForSend(
      environmentId,
      readDraftAttachments(keyOf(runId)),
      signal,
    );
    return uploaded._tag === "Ready"
      ? { _tag: "Ready", attachments: uploaded.references }
      : { _tag: "Failed", reason: uploaded.message };
  },
  backToList: (box) => {
    const { name, threadRef } = appAtomRegistry.get(activeNavigationRouteAtom);
    const isBox =
      name === "Thread" &&
      threadRef !== null &&
      scopedThreadKey(threadRef) === scopedThreadKey(box);
    if (isBox && routeUnderActive() === "NeedsYou") goBackInActiveStack();
  },
};
