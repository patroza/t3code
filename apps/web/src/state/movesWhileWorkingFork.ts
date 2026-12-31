/** Fork: which threads can go to another machine while they work, see client-runtime's familyMove.ts. */
import { createMovesWhileWorking, familyKey } from "@t3tools/client-runtime/state/family-move";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentThreadDetails, threadEnvironment } from "./threads";

export const movesWhileWorkingAtoms = createMovesWhileWorking({
  serverConfigsAtom: Atom.make((get) => get(environmentPresentations.serverConfigsAtom)),
  snapshotAtom: (id) => threadEnvironment.snapshotAtom(id),
  connectionPhaseAtom: (id) => environmentPresentations.connectionPhaseAtom(id),
  subagentsAtom: (ref) => environmentThreadDetails.subagentsSourceAtom(ref),
});

export const openThreadMovesWhileWorking = (ref: ScopedThreadRef): boolean =>
  appAtomRegistry.get(movesWhileWorkingAtoms.openAtom(familyKey(ref)));
export const listedThreadMovesWhileWorking = (ref: ScopedThreadRef): boolean =>
  appAtomRegistry.get(movesWhileWorkingAtoms.listedAtom(familyKey(ref)));
