/** Fork: answers to question cards, see client-runtime's cardAnswers.ts. */
import * as Atom from "effect/reactivity/Atom";
import { forgetCardAnswers } from "@t3tools/client-runtime/state/card-answer-state";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import { cardAnswerFiles, createCardAnswers } from "@t3tools/client-runtime/state/card-answers";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { m } from "../i18n/messages.ts";
import { currentAppState } from "../platform/deviceSignals.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { answerDrafts } from "./cardAnswerDrafts.ts";
import { readLastingFile } from "./lastingFile.ts";
import { showAlert } from "../ui/uikit.ts";
import { environmentCatalog, environmentPresentations, environmentShell } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";
import { userInputDraftsAtom } from "./threadRequests.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  foregroundReturnsAtom,
  threadEnvironment,
} from "./threads.ts";

const NO_DRAFTS = {};
const cardDraftsAtom = Atom.family((key: string) =>
  Atom.map(userInputDraftsAtom, (drafts) => drafts[key] ?? NO_DRAFTS),
);

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  storage: cardAnswerFiles({
    read: readLastingFile,
    write: async (name, text) => t3Platform().writeDocumentFile(name, text),
  }),
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  connectNow: environmentCatalog.retryNow,
  connectionStateAtom: environmentCatalog.stateAtom,
  returnsAtom: foregroundReturnsAtom,
  isInView: () => currentAppState() !== "background",
  threadDrafts: ({ environmentId, threadId }, requestId) =>
    appAtomRegistry.get(userInputDraftsAtom)[
      userInputDraftKey(environmentId, threadId, requestId)
    ] ?? NO_DRAFTS,
  commands: threadEnvironment,
  messages: async () => m,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  pendingRequestsAtom: openRequestsOf(environmentThreadDetails).openRequestsAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  notify: (title, text, closed) => void showAlert(title, text).then(closed),
  restore: ({ environmentId, threadId, requestId, drafts }) =>
    appAtomRegistry.set(userInputDraftsAtom, {
      [userInputDraftKey(environmentId, threadId, requestId)]: drafts,
      ...appAtomRegistry.get(userInputDraftsAtom),
    }),
  cardDrafts: {
    atom: ({ environmentId, threadId }, requestId) =>
      cardDraftsAtom(userInputDraftKey(environmentId, threadId, requestId)),
    write: ({ environmentId, threadId }, requestId, drafts) =>
      appAtomRegistry.set(userInputDraftsAtom, {
        ...appAtomRegistry.get(userInputDraftsAtom),
        [userInputDraftKey(environmentId, threadId, requestId)]: { ...drafts },
      }),
  },
  box: answerDrafts,
  randomId: randomUUID,
});

clearWhenEnvironmentRemoved(forgetCardAnswers);

/** App's hook: sends the answers that still waited when the app was closed. */
export const startCardAnswers = () => cardAnswers.start();
