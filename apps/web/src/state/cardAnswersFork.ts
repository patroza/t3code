/** Fork: answers to question cards on web and desktop, see client-runtime's cardAnswers.ts. */
import {
  type CardAnswer,
  createCardAnswers,
  decodeCardAnswer,
  encodeCardAnswer,
} from "@t3tools/client-runtime/state/card-answers";
import { getMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

const PREFIX = "t3code:card-answer:";
const keyOf = ({ messageId }: Pick<CardAnswer, "messageId">) => `${PREFIX}${messageId}`;

// One key for each answer: several tabs share the storage, and none may drop another's, or put one
// back that was dealt with there.
const mine = new Map<string, string>();
async function load(): Promise<ReadonlyArray<CardAnswer>> {
  const keys = Object.keys(localStorage).filter((key) => key.startsWith(PREFIX));
  return keys.flatMap((key) => {
    const json = localStorage.getItem(key) ?? "";
    const answer = decodeCardAnswer(json);
    if (answer === null) return [];
    mine.set(key, encodeCardAnswer(answer));
    return [answer];
  });
}
async function save(answers: ReadonlyArray<CardAnswer>): Promise<void> {
  const kept = new Set(answers.map(keyOf));
  for (const key of mine.keys()) {
    if (kept.has(key)) continue;
    localStorage.removeItem(key);
    mine.delete(key);
  }
  for (const answer of answers) {
    const json = encodeCardAnswer(answer);
    if (mine.get(keyOf(answer)) === json) continue;
    localStorage.setItem(keyOf(answer), json);
    mine.set(keyOf(answer), json);
  }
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
  notify: (title, description, onClose) => {
    toastManager.add({
      ...stackedThreadToast({ type: "warning", title, description, timeout: 0 }),
      onClose,
    });
  },
  randomId: randomUUID,
});
