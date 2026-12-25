import { RegistryContext } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { leadThreads } from "../../state/leadThreads";

/** Asks a lead for a summary, or takes the offer away. */
export function useLeadCatchUp() {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const report = (title: string, result: Awaited<ReturnType<typeof leadThreads.catchUp>>) => {
    if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(title, errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`);
  };
  return {
    catchUp: async (ref: ScopedThreadRef) =>
      report(
        gt`Could not ask the lead`,
        await leadThreads.catchUp(registry, ref, {
          text: gt`Catch me up`,
          creationSource: "mobile",
        }),
      ),
    dismissCatchUp: async (ref: ScopedThreadRef) =>
      report(
        gt`Could not update the lead thread`,
        await leadThreads.dismissCatchUp(registry, ref, uuidv4),
      ),
  };
}
