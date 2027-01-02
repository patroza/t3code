/** Fork: how the "Continue on another machine" sheet opens, as in apps/mobile's threadHandoffRoute. */
import { familyKey } from "@t3tools/client-runtime/state/family-move";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { familyMoves } from "../state/familyMove.ts";
import { leadThreads } from "../state/leadThreads.ts";
import { appAtomRegistry } from "../state/registry.ts";

/** At full height for a family: Android lays a sheet out that tall, and hides what is below its edge. */
export const threadHandoffSheet = (threadRef: ScopedThreadRef) =>
  // A lead's threads can be on a machine whose list is not here yet.
  appAtomRegistry.get(leadThreads.isLeadAtom(threadRef)) ||
  appAtomRegistry.get(familyMoves.hasFamilyAtom(familyKey(threadRef)))
    ? { sheetDetents: [1], sheetFitsContent: false }
    : {};
