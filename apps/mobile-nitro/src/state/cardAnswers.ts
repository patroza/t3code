/** Fork: answers to question cards, see client-runtime's cardAnswers.ts. */
import { forgetCardAnswers } from "@t3tools/client-runtime/state/card-answer-state";
import {
  createCardAnswers,
  decodeCardAnswer,
  encodeCardAnswer,
} from "@t3tools/client-runtime/state/card-answers";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { m } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { showAlert } from "../ui/uikit.ts";
import { environmentPresentations, environmentShell } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";
import { userInputDraftsAtom } from "./threadRequests.ts";
import { environmentThreadShells, threadEnvironment } from "./threads.ts";

const FILE = "card-answers.json";

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  // One answer on each line, so that one unreadable answer drops only itself.
  load: async () =>
    ((await t3Platform().readCacheFile(FILE)) ?? "")
      .split("\n")
      .flatMap((line) => decodeCardAnswer(line) ?? []),
  save: async (answers) => {
    await t3Platform().writeCacheFile(
      FILE,
      answers.map((answer) => encodeCardAnswer(answer)).join("\n"),
    );
  },
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  commands: threadEnvironment,
  messages: async () => m,
  isListed: (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)) !== null,
  notify: (title, text, closed) => void showAlert(title, text).then(closed),
  restore: ({ environmentId, threadId, requestId, drafts }) =>
    appAtomRegistry.set(userInputDraftsAtom, {
      [userInputDraftKey(environmentId, threadId, requestId)]: drafts,
      ...appAtomRegistry.get(userInputDraftsAtom),
    }),
  randomId: randomUUID,
});

clearWhenEnvironmentRemoved(forgetCardAnswers);

/** App's hook: sends the answers that still waited when the app was closed. */
export const startCardAnswers = () => cardAnswers.start();
