/** Fork: answers to question cards on web and desktop, see client-runtime's cardAnswers.ts. */
import { draftsForField } from "@t3tools/client-runtime/state/card-answer-box";
import {
  cardAnswerKeys,
  createCardAnswers,
  putBackCardDrafts,
} from "@t3tools/client-runtime/state/card-answers";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { getMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { usePendingUserInputAnswers } from "../questionAttachments";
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
  commands: threadEnvironment,
  messages: getMessages,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  notify: (title, description, onClose) => {
    toastManager.add({
      ...stackedThreadToast({ type: "warning", title, description, timeout: 0 }),
      onClose,
    });
  },
  // The question is on a card or in its thread's message field, and each has its own drafts.
  restore: ({ environmentId, threadId, requestId, drafts }) => {
    putBackCardDrafts(appAtomRegistry, requestId, drafts);
    usePendingUserInputAnswers.setState((all) => ({
      [userInputDraftKey(environmentId, threadId, requestId)]: draftsForField(
        answerDrafts,
        { environmentId, threadId },
        requestId,
        drafts,
      ),
      ...all,
    }));
  },
  box: answerDrafts,
  randomId: randomUUID,
});
