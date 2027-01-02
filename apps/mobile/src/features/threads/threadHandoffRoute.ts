/** Fork: how the "Continue on another machine" sheet opens. */
import { familyKey } from "@t3tools/client-runtime/state/family-move";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { AppScreenOptions } from "../../native/glass-header-options";
import { appAtomRegistry } from "../../state/atom-registry";
import { familyMoves } from "../../state/familyMove";
import { leadThreads } from "../../state/leadThreads";
import { sheetRoute } from "../layout/route-options";

/** A family's choices and tree need the height; at half of it, only the button to move shows. */
export function threadHandoffRoute(threadRef: ScopedThreadRef): AppScreenOptions {
  const options = sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 });
  // A lead's threads can be on a machine whose list is not here yet.
  return appAtomRegistry.get(leadThreads.isLeadAtom(threadRef)) ||
    appAtomRegistry.get(familyMoves.hasFamilyAtom(familyKey(threadRef)))
    ? { ...options, sheetInitialDetentIndex: "last" }
    : options;
}
