/** Fork: the web composer's drafts for answers to question cards, see cardAnswerBoxFork.ts. */
import {
  type AnswerDrafts,
  cardAnswerRequest,
  withoutFileChips,
} from "@t3tools/client-runtime/state/card-answer-box";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import type { AnyRouter } from "@tanstack/react-router";
import { getMessages, msg } from "gt-react";

import { movePendingKeys, pendingKeyOwners } from "../components/chat/pendingKeys";
import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "../components/chat/preparingComposerImages";
import { discardQueuedEditDraft } from "../components/chat/queuedMessageEdit";
import {
  type ComposerThreadTarget,
  composerTargetKey,
  type DraftId,
  queuedRunEditDraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  startAttachmentUpload,
} from "../lib/attachmentUploadQueue";
import { answerContextRecords, projectPendingUserInputAnswer } from "../pendingUserInput";
import { moveDraftAttachments } from "../questionAttachments";
import { canRetryVoiceInput, hasActiveVoiceInput } from "../speech/voiceInputSession";
import { buildThreadRouteParams } from "../threadRoutes";

/** Named after the thread that asked, so it is the same draft whichever box it is opened in. */
export const answerDraftOf = (runId: RunId): DraftId =>
  queuedRunEditDraftId(cardAnswerRequest(runId)!.thread, runId);
const CARD_DRAFT = encodeURIComponent("card-answer:");
export const isCardAnswerDraft = (target: ComposerThreadTarget): boolean =>
  typeof target === "string" && target.includes(`:${CARD_DRAFT}`);

const readDraft = (runId: RunId) =>
  useComposerDraftStore.getState().getComposerDraft(answerDraftOf(runId));

const read: AnswerDrafts["read"] = (runId) => {
  const draft = readDraft(runId);
  if (!draft) return { text: "", files: [] };
  return {
    text: String(
      projectPendingUserInputAnswer(
        withoutFileChips(draft.prompt),
        answerContextRecords(draft, draft),
      ),
    ),
    files: [...draft.images, ...draft.files].map(({ name }) => name),
  };
};

/** The place in the history that the list was left from, for the way back. */
let leftList: { readonly router: Pick<AnyRouter, "history">; readonly index: number } | null = null;
const historyIndex = (router: Pick<AnyRouter, "history">): number =>
  (router.history.location.state as { readonly __TSR_index?: number }).__TSR_index ?? -1;
export const rememberList = (router: Pick<AnyRouter, "history">): void => {
  leftList = { router, index: historyIndex(router) };
};

export const answerDrafts: AnswerDrafts = {
  read,
  isPreparing: (runId) => {
    const draft = answerDraftOf(runId);
    return countPreparingComposerImages(draft) > 0 || [...pendingKeyOwners()].includes(draft);
  },
  setText: (runId, text) => useComposerDraftStore.getState().setPrompt(answerDraftOf(runId), text),
  clear: (runId) => {
    if (readDraft(runId)) discardQueuedEditDraft(answerDraftOf(runId));
  },
  moveToMessage: (runId, box) => {
    const { text } = read(runId);
    const store = useComposerDraftStore.getState();
    const unsent = store.getComposerDraft(box)?.prompt ?? "";
    store.setPrompt(box, [unsent, text].filter((part) => part.trim() !== "").join("\n\n"));
    moveDraftAttachments(answerDraftOf(runId), box);
    movePendingKeys(answerDraftOf(runId), composerTargetKey(box));
    movePreparingComposerImagesToThread(composerTargetKey(answerDraftOf(runId)), box);
    discardQueuedEditDraft(answerDraftOf(runId));
  },
  isRecording: (runId) => hasActiveVoiceInput(composerTargetKey(answerDraftOf(runId))),
  canRetryRecording: (runId) => canRetryVoiceInput(composerTargetKey(answerDraftOf(runId))),
  runIds: () =>
    Object.keys(useComposerDraftStore.getState().draftsByThreadKey)
      .filter((key) => isCardAnswerDraft(key as DraftId))
      .map((key) => RunId.make(decodeURIComponent(key.slice(key.lastIndexOf(":") + 1)))),
  upload: async (runId, environmentId) => {
    const draftTarget = answerDraftOf(runId);
    const draft = readDraft(runId);
    const images = [...(draft?.images ?? []), ...(draft?.files ?? [])];
    for (const image of images) {
      startAttachmentUpload({ environmentId, image, draftTarget, force: false });
    }
    await awaitAttachmentUploads(images.map(({ id }) => id));
    await refreshExpiredAttachmentUploads({ environmentId, images, draftTarget });
    const uploaded = getUploadedAttachments({ environmentId, images });
    if (uploaded !== null) {
      return { _tag: "Ready", attachments: uploaded as UserInputAttachments[string] };
    }
    const m = await getMessages();
    return {
      _tag: "Failed",
      reason: m(msg("Not sent: an image could not be uploaded. Retry or remove it.")),
    };
  },
  backToList: (box) => {
    const left = leftList;
    leftList = null;
    if (left === null || historyIndex(left.router) !== left.index + 1) return;
    const { environmentId, threadId } = buildThreadRouteParams(box);
    const { pathname } = left.router.history.location;
    if (pathname.includes(environmentId) && decodeURIComponent(pathname).endsWith(threadId)) {
      left.router.history.back();
    }
  },
};
