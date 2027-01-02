/** Fork: answers to question cards on web and desktop, see client-runtime's cardAnswers.ts. */
import {
  cardAnswerKeys,
  createCardAnswers,
  putBackCardDrafts,
  withAttachedDrafts,
} from "@t3tools/client-runtime/state/card-answers";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import { getMessages } from "gt-react";
import { createElement } from "react";

import { environmentCatalog } from "../connection/catalog";
import { machineReturnsAtom } from "../connection/machineSleepFork";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { useComposerDraftStore } from "../composerDraftStore";
import { questionAttachmentDraftId, usePendingUserInputAnswers } from "../questionAttachments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { answerDrafts } from "./cardAnswerDraftsFork";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  storage: cardAnswerKeys(() => localStorage),
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  connectNow: environmentCatalog.retryNow,
  connectionStateAtom: environmentCatalog.stateAtom,
  returnsAtom: machineReturnsAtom,
  threadDrafts: ({ environmentId, threadId }, requestId) =>
    withAttachedDrafts(
      usePendingUserInputAnswers.getState()[userInputDraftKey(environmentId, threadId, requestId)],
      Object.fromEntries(
        Object.entries(useComposerDraftStore.getState().draftsByThreadKey).map(([key, draft]) => [
          key,
          { attachmentCount: draft.images.length + draft.files.length },
        ]),
      ),
      questionAttachmentDraftId(environmentId, threadId, requestId, ""),
    ),
  commands: threadEnvironment,
  messages: getMessages,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  pendingRequestsAtom: openRequestsOf(environmentThreadDetails).openRequestsAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  notify: (title, description, onClose) => {
    toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title,
        // What was not sent and why are two paragraphs.
        description: createElement("span", { className: "whitespace-pre-line" }, description),
        timeout: 0,
      }),
      onClose,
    });
  },
  // The question is on a card or in its thread's message field, and each has its own drafts.
  restore: ({ environmentId, threadId, requestId, drafts }) => {
    putBackCardDrafts(appAtomRegistry, requestId, drafts);
    usePendingUserInputAnswers.setState((all) => ({
      [userInputDraftKey(environmentId, threadId, requestId)]: drafts,
      ...all,
    }));
  },
  box: answerDrafts,
  randomId: randomUUID,
});
