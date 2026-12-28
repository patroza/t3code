/** Fork: the composer's drafts for answers to question cards, see client-runtime's cardAnswerBox.ts. */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type AnswerDrafts,
  cardAnswerRequest,
  isCardAnswerRunId,
  withoutFileChips,
} from "@t3tools/client-runtime/state/card-answer-box";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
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
  waitForComposerDraftsLoaded,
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

const isAnswerKey = (key: string) => isCardAnswerRunId(key.slice(key.lastIndexOf("~") + 1));
/**
 * Composer's hook: where speech goes that started in the draft `started`, now that the composer
 * shows `shown`. Between a message and an answer it never changes sides.
 */
export const voiceDraftKey = (started: string, shown: string): string =>
  isAnswerKey(started) || isAnswerKey(shown) ? started : shown;

export const answerDrafts: AnswerDrafts = {
  read,
  loaded: waitForComposerDraftsLoaded,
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
  isRecording: (runId) => {
    const { ownerKey, state } = globalVoiceSession.getSnapshot();
    return ownerKey === keyOf(runId) && voiceInputBlocksSubmission(state);
  },
  canRetryRecording: (runId) => {
    const { ownerKey, state } = globalVoiceSession.getSnapshot();
    return ownerKey === keyOf(runId) && state.errorAction === "retry";
  },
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
