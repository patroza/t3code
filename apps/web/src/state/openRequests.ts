import { useAtomValue } from "@effect/atom-react";
import { cardAnswersAtom, openCardRequests } from "@t3tools/client-runtime/state/card-answer-state";
import { openRequestsOf, requestsFromRow } from "@t3tools/client-runtime/state/open-requests";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadDetails } from "./threads";

const NOTHING = Atom.make(null);

/**
 * ChatView's hook: the open question from the thread's row until the thread itself has it, and
 * nothing that was answered here.
 */
export function useOpenRequests(
  ref: ScopedThreadRef | null,
  loaded: PendingThreadRequests | null,
): PendingThreadRequests | null {
  const early = useAtomValue(
    ref === null ? NOTHING : openRequestsOf(environmentThreadDetails).earlyRequestsAtom(ref),
  );
  const answers = useAtomValue(cardAnswersAtom);
  const requests = early ?? loaded;
  return ref && requests && openCardRequests(ref, requests, answers, requestsFromRow);
}
