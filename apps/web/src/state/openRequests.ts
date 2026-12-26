import { useAtomValue } from "@effect/atom-react";
import { openRequestsOf } from "@t3tools/client-runtime/state/open-requests";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadDetails } from "./threads";

const NOTHING = Atom.make(null);

/** ChatView's hook: the open question from the thread's row until the thread itself has it. */
export const useOpenRequests = (
  ref: ScopedThreadRef | null,
  loaded: PendingThreadRequests | null,
): PendingThreadRequests | null =>
  useAtomValue(
    ref === null ? NOTHING : openRequestsOf(environmentThreadDetails).earlyRequestsAtom(ref),
  ) ?? loaded;
