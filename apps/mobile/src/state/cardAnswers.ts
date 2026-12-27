/** Fork: answers to question cards on the phone, see client-runtime's cardAnswers.ts. */
import {
  type CardAnswer,
  createCardAnswers,
  decodeCardAnswer,
  encodeCardAnswer,
} from "@t3tools/client-runtime/state/card-answers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { getMessages } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { environmentSession, sessionHasScope } from "./session";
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

const mayAnswerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    ),
  ),
);

export const cardAnswers = createCardAnswers({
  registry: appAtomRegistry,
  load,
  save,
  shellStatusAtom: environmentShell.statusAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  mayAnswerAtom,
  run: ({ environmentId, threadId, requestId, commandId, answers }, signal) => {
    const options = { reportFailure: false, signal };
    return answers === null
      ? runAtomCommand(
          appAtomRegistry,
          threadEnvironment.dismissUserInput,
          { environmentId, input: { commandId, threadId, requestId } },
          options,
        )
      : runAtomCommand(
          appAtomRegistry,
          threadEnvironment.respondToUserInput,
          { environmentId, input: { commandId, threadId, requestId, answers } },
          options,
        );
  },
  messages: getMessages,
  hasThread: (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)) !== null,
  stranded: (title, text) => Dialog.alert(title, text),
  randomId: uuidv4,
});

/** App's hook: sends the answers that still waited when the app was closed. */
export function installCardAnswers(): () => void {
  cardAnswers.start();
  return () => undefined;
}
