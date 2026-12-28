/** Fork: the phone's composer drafts for answers to question cards, see client-runtime's cardAnswerBox.ts. */
import {
  type AnswerDrafts,
  isCardAnswerRunId,
  withoutFileChips,
} from "@t3tools/client-runtime/state/card-answer-box";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { getMessages, msg } from "gt-react-native";

import { voiceInputAtom } from "../features/voice-input/VoiceInputProvider";
import { prepareTurnAttachments } from "../lib/attachmentUpload";
import { rootNavigationRef } from "../lib/rootNavigation";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { uploadComposerAttachmentShared } from "./composer-attachment-uploads";
import {
  hasComposerDraftOperations,
  moveComposerAttachmentImports,
} from "./composerDraftOperations";
import { queuedEditDraftKey } from "./queued-edit-draft-key";
import {
  clearComposerDraft,
  composerDraftsAtom,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

const keyOf = (runId: RunId) => queuedEditDraftKey("", runId);

const read: AnswerDrafts["read"] = (runId) => {
  const { text, context, attachments } = getComposerDraftSnapshot(keyOf(runId));
  return {
    text: projectComposerContextForProvider({
      text: withoutFileChips(text),
      records: context?.records ?? [],
    }),
    files: attachments.map(({ name }) => name),
  };
};

export const answerDrafts: AnswerDrafts = {
  read,
  isPreparing: (runId) => hasComposerDraftOperations(keyOf(runId)),
  setText: (runId, text) => setComposerDraftText(keyOf(runId), text),
  clear: (runId) => {
    if (keyOf(runId) in appAtomRegistry.get(composerDraftsAtom)) clearComposerDraft(keyOf(runId));
  },
  moveToMessage: (runId, box) => {
    const from = keyOf(runId);
    const to = scopedThreadKey(box.environmentId, box.threadId);
    const { text, attachments, context } = getComposerDraftSnapshot(from);
    mergeComposerDraftContent(to, {
      text,
      attachments,
      ...(context ? { context } : {}),
    }).catch((error: unknown) => {
      console.warn("[card-answer] could not persist the moved answer", error);
    });
    moveComposerAttachmentImports(from, to);
    clearComposerDraft(from, { deferAttachmentCleanup: true });
  },
  isRecording: (runId) => {
    const { ownerKey, state } = appAtomRegistry.get(voiceInputAtom).session.getSnapshot();
    return ownerKey === keyOf(runId) && voiceInputBlocksSubmission(state);
  },
  canRetryRecording: (runId) => {
    const { ownerKey, state } = appAtomRegistry.get(voiceInputAtom).session.getSnapshot();
    return ownerKey === keyOf(runId) && state.errorAction === "retry";
  },
  loaded: waitForComposerDraftsLoaded,
  runIds: () =>
    Object.keys(appAtomRegistry.get(composerDraftsAtom)).flatMap((key) => {
      const runId = key.slice(key.lastIndexOf("~") + 1);
      return isCardAnswerRunId(runId) ? [RunId.make(runId)] : [];
    }),
  upload: async (runId, environmentId, signal) => {
    const prepared = await Effect.runPromise(
      prepareTurnAttachments({
        environmentId,
        attachments: getComposerDraftSnapshot(keyOf(runId)).attachments,
        supportsImageUploads: true,
        uploadAttachment: (attachment) => uploadComposerAttachmentShared(environmentId, attachment),
      }),
      { signal },
    );
    if (prepared.status === "ready") {
      return {
        _tag: "Ready",
        attachments: prepared.attachments as unknown as UserInputAttachments[string],
      };
    }
    const m = await getMessages();
    return { _tag: "Failed", reason: m(msg("The images could not be uploaded.")) };
  },
  backToList: ({ threadId }) => {
    if (!rootNavigationRef.isReady()) return;
    const { routes = [], index = 0 } = rootNavigationRef.getRootState() ?? {};
    const shown = routes[index];
    const isBox =
      shown?.name === "Thread" &&
      (shown.params as { readonly threadId?: string } | undefined)?.threadId === threadId;
    if (isBox && routes[index - 1]?.name === "NeedsYou") rootNavigationRef.goBack();
  },
};
