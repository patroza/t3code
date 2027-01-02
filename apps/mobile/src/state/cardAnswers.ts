/** Fork: answers to question cards on the phone, see client-runtime's cardAnswers.ts. */
import {
  cardAnswerFiles,
  createCardAnswers,
  putBackCardDrafts,
  withAttachedDrafts,
} from "@t3tools/client-runtime/state/card-answers";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import { getMessages, msg } from "gt-react-native";
import { AppState } from "react-native";

import * as Dialog from "../components/ui/Dialog";
import { environmentCatalog } from "../connection/catalog";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { answerDrafts } from "./cardAnswerDrafts";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";
import { questionAttachmentDraftKey } from "./question-attachments";
import { composerDraftsAtom } from "./use-composer-drafts";
import { userInputDraftsByRequestKeyAtom } from "./use-selected-thread-requests";
import {
  environmentThreadDetails,
  environmentThreadShells,
  foregroundReturnsAtom,
  threadEnvironment,
} from "./threads";

async function savedFile(name: string) {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, name);
}

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  storage: cardAnswerFiles({
    read: async (name) => {
      const file = await savedFile(name);
      return file.exists ? file.text() : null;
    },
    write: async (name, text) => writeFileAtomically(await savedFile(name), text),
  }),
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  connectNow: environmentCatalog.retryNow,
  connectionStateAtom: environmentCatalog.stateAtom,
  returnsAtom: foregroundReturnsAtom,
  isInView: () => AppState.currentState !== "background",
  threadDrafts: ({ environmentId, threadId }, requestId) =>
    withAttachedDrafts(
      appAtomRegistry.get(userInputDraftsByRequestKeyAtom)[
        userInputDraftKey(environmentId, threadId, requestId)
      ],
      Object.fromEntries(
        Object.entries(appAtomRegistry.get(composerDraftsAtom)).map(([key, draft]) => [
          key,
          { attachmentCount: draft.attachments.length },
        ]),
      ),
      questionAttachmentDraftKey(environmentId, threadId, requestId, ""),
    ),
  commands: threadEnvironment,
  messages: getMessages,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  pendingRequestsAtom: openRequestsOf(environmentThreadDetails).openRequestsAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  notify: (title, text, onPress) =>
    void getMessages().then((m) =>
      Dialog.alert(title, text, [{ text: m(msg("OK")), onPress }], { cancelable: false }),
    ),
  // The question is on a card or in its thread's own panel, and each has its own drafts.
  restore: ({ environmentId, threadId, requestId, drafts }) => {
    putBackCardDrafts(appAtomRegistry, requestId, drafts);
    appAtomRegistry.update(userInputDraftsByRequestKeyAtom, (all) => ({
      [userInputDraftKey(environmentId, threadId, requestId)]: drafts,
      ...all,
    }));
  },
  box: answerDrafts,
  randomId: uuidv4,
});

/** App's hook: sends the answers that still waited when the app was closed. */
export function installCardAnswers(): () => void {
  cardAnswers.start();
  return () => undefined;
}
