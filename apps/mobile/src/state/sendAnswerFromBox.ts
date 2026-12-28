/** Fork: the composer's send while it answers a question card, see client-runtime's cardAnswerBox.ts. */
import { sendCardAnswerBox } from "@t3tools/client-runtime/state/card-answer-box";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import * as Dialog from "../components/ui/Dialog";

export async function sendAnswerFromBox(box: ScopedThreadRef): Promise<void> {
  const problem = await sendCardAnswerBox(box);
  if (problem !== null) Dialog.alert(problem);
}
