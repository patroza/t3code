/** Fork: answers to question cards on the phone, see client-runtime's cardAnswers.ts. */
import {
  type CardAnswer,
  createCardAnswers,
  decodeCardAnswer,
  encodeCardAnswer,
} from "@t3tools/client-runtime/state/card-answers";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

async function savedFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "card-answers.json");
}
// One answer on each line, so that one unreadable answer drops only itself.
async function load(): Promise<ReadonlyArray<CardAnswer>> {
  const file = await savedFile();
  if (!file.exists) return [];
  return (await file.text()).split("\n").flatMap((line) => decodeCardAnswer(line) ?? []);
}
async function save(answers: ReadonlyArray<CardAnswer>): Promise<void> {
  await writeFileAtomically(
    await savedFile(),
    answers.map((answer) => encodeCardAnswer(answer)).join("\n"),
  );
}

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  load,
  save,
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  commands: threadEnvironment,
  messages: getMessages,
  isListed: (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)) !== null,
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
