import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";

/** Asks a lead for a summary, or takes the offer away. */
export function useLeadCatchUp() {
  const m = useMessages();
  const report = (title: string, result: Awaited<ReturnType<typeof leadThreads.catchUp>>) => {
    if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    void showAlert(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  };
  return {
    catchUp: async (ref: ScopedThreadRef) =>
      report(
        m(msg("Could not ask the lead")),
        await leadThreads.catchUp(appAtomRegistry, ref, {
          text: m(msg("Catch me up")),
          creationSource: "mobile",
        }),
      ),
    dismissCatchUp: async (ref: ScopedThreadRef) =>
      report(
        m(msg("Could not update the lead thread")),
        await leadThreads.dismissCatchUp(appAtomRegistry, ref, randomUUID),
      ),
  };
}
