/** Fork: answers to question cards on web and desktop, see client-runtime's cardAnswers.ts. */
import {
  cardAnswerKeys,
  createCardAnswers,
  putBackCardDrafts,
  withAttachedDrafts,
} from "@t3tools/client-runtime/state/card-answers";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import * as Atom from "effect/reactivity/Atom";
import { getMessages } from "gt-react";
import { createElement } from "react";

import { environmentCatalog } from "../connection/catalog";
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

const CHECK_EVERY_MS = 5_000;
/** A hidden tab runs its timers once a minute, so only a longer gap says that it slept. */
const SLEPT_MS = { visible: 15_000, hidden: 90_000 };
/** Counts how often this machine was asleep: no event tells that in every browser. */
const returnsAtom = Atom.make((get) => {
  let returns = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const gap = Date.now() - last;
    last += gap;
    if (gap > SLEPT_MS[document.visibilityState]) get.setSelf((returns += 1));
  }, CHECK_EVERY_MS);
  get.addFinalizer(() => clearInterval(timer));
  return returns;
}).pipe(Atom.keepAlive);

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  storage: cardAnswerKeys(() => localStorage),
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  connectNow: environmentCatalog.retryNow,
  connectionStateAtom: environmentCatalog.stateAtom,
  returnsAtom,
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
