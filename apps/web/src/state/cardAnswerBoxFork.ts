/** Fork: the message box as the answer field of a question card, see client-runtime's cardAnswerBox.ts. */
import { useAtomValue } from "@effect/atom-react";
import { cardAnswerBoxAtom } from "@t3tools/client-runtime/state/card-answer-box";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type RefObject, useEffect } from "react";

import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import type { useQueuedRunEdit } from "../components/chat/useQueuedRunEdit";
import { answerDraftOf } from "./cardAnswerDraftsFork";
import { cardAnswers } from "./cardAnswersFork";

type QueuedRunEdit = ReturnType<typeof useQueuedRunEdit>;

/**
 * ChatView's hook: while this thread's box answers a card, it looks like the edit of a queued
 * message, with a draft of its own and a send that goes to the card.
 */
export function useCardAnswerBox(
  threadRef: ScopedThreadRef,
  composerRef: RefObject<ChatComposerHandle | null>,
  queuedRunEdit: QueuedRunEdit,
): QueuedRunEdit {
  const box = useAtomValue(cardAnswerBoxAtom(threadRef));
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the message box once it is there, and ends an answer opened from the list when its thread is left
  useEffect(() => {
    if (box === null) return;
    const ref = { environmentId, threadId };
    let tries = 0;
    const focus = () => {
      if (composerRef.current) composerRef.current.focusAtEnd();
      else if ((tries += 1) < 100) timer = window.setTimeout(focus, 100);
    };
    let timer = window.setTimeout(focus, 0);
    const leave = cardAnswers.presentBox(ref);
    return () => {
      window.clearTimeout(timer);
      leave();
    };
  }, [box, composerRef, environmentId, threadId]);
  if (box === null) return queuedRunEdit;
  return {
    ...queuedRunEdit,
    editingRunId: null,
    isEditing: true,
    isSaving: false,
    draftTarget: answerDraftOf(box.edit.runId),
    editingAttachments: [],
    removedEditingAttachments: [],
    canMoveEditToStash: false,
    beginEdit: (request) => {
      cardAnswers.leaveBox(threadRef, { stay: true });
      queuedRunEdit.beginEdit(request);
    },
    saveEdit: async (_content, setThreadError) => {
      setThreadError(threadId, await cardAnswers.sendBox(threadRef));
    },
  };
}
