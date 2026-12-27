/** Fork: answers to question cards on web and desktop, see client-runtime's cardAnswers.ts. */
import {
  type CardAnswer,
  createCardAnswers,
  decodeCardAnswer,
  encodeCardAnswer,
} from "@t3tools/client-runtime/state/card-answers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentSession, sessionHasScope } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

const PREFIX = "t3code:card-answer:";
const keyOf = ({ messageId }: Pick<CardAnswer, "messageId">) => `${PREFIX}${messageId}`;

// One key for each answer: several tabs share the storage, and none may drop another's.
const mine = new Set<string>();
async function load(): Promise<ReadonlyArray<CardAnswer>> {
  const keys = Object.keys(localStorage).filter((key) => key.startsWith(PREFIX));
  return keys.flatMap((key) => {
    const answer = decodeCardAnswer(localStorage.getItem(key) ?? "");
    if (answer === null) return [];
    mine.add(key);
    return [answer];
  });
}
async function save(answers: ReadonlyArray<CardAnswer>): Promise<void> {
  const kept = new Set(answers.map(keyOf));
  for (const key of mine) {
    if (kept.has(key)) continue;
    localStorage.removeItem(key);
    mine.delete(key);
  }
  for (const answer of answers) {
    localStorage.setItem(keyOf(answer), encodeCardAnswer(answer));
    mine.add(keyOf(answer));
  }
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
  stranded: (title, description) => {
    toastManager.add(stackedThreadToast({ type: "warning", title, description, timeout: 0 }));
  },
  randomId: randomUUID,
});
