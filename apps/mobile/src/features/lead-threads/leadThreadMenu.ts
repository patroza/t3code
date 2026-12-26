import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { createLeadThreadMenu } from "@t3tools/client-runtime/state/lead-threads";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type M, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { leadThreads } from "../../state/leadThreads";

/** Whether the command went through. Says why when it did not. */
export function leadCommandSucceeded(result: AtomCommandResult<unknown, unknown>, m: M): boolean {
  if (result._tag !== "Failure") return true;
  if (!isAtomCommandInterrupted(result)) {
    Dialog.alert(
      m(msg("Could not update the lead thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  }
  return false;
}

export const leadThreadMenu = createLeadThreadMenu({
  leadThreads,
  registry: appAtomRegistry,
  newId: uuidv4,
  creationSource: "mobile",
  onResult: (result: Parameters<typeof leadCommandSucceeded>[0], m) =>
    void leadCommandSucceeded(result, m),
});
