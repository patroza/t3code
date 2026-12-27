/** Fork: answers to question cards on web and desktop, see client-runtime's cardAnswers.ts. */
import { cardAnswerKeys, createCardAnswers } from "@t3tools/client-runtime/state/card-answers";
import { getMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  storage: cardAnswerKeys(() => localStorage),
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  commands: threadEnvironment,
  messages: getMessages,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  notify: (title, description, onClose) => {
    toastManager.add({
      ...stackedThreadToast({ type: "warning", title, description, timeout: 0 }),
      onClose,
    });
  },
  randomId: randomUUID,
});
