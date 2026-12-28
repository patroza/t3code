/** Fork: opens the list of everything that waits for the user, from anywhere. */
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";

/** Counts the openings, so that the dialog can tell a new one from the one it closed. */
export const needsYouOpeningAtom = Atom.make(0).pipe(Atom.keepAlive);

export const openNeedsYou = () =>
  appAtomRegistry.set(needsYouOpeningAtom, appAtomRegistry.get(needsYouOpeningAtom) + 1);
