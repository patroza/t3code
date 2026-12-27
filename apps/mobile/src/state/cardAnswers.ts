/** Fork: answers to question cards on the phone, see client-runtime's cardAnswers.ts. */
import { cardAnswerFiles, createCardAnswers } from "@t3tools/client-runtime/state/card-answers";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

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
  commands: threadEnvironment,
  messages: getMessages,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  notify: (title, text, onPress) =>
    void getMessages().then((m) =>
      Dialog.alert(title, text, [{ text: m(msg("OK")), onPress }], { cancelable: false }),
    ),
  randomId: uuidv4,
});

/** App's hook: sends the answers that still waited when the app was closed. */
export function installCardAnswers(): () => void {
  cardAnswers.start();
  return () => undefined;
}
