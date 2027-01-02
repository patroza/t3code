/** Fork: which threads can go to another machine while they work, see client-runtime's familyMove.ts. */
import { useAtomValue } from "@effect/atom-react";
import {
  createMovesWhileWorking,
  familyCanStartMove,
  familyKey,
} from "@t3tools/client-runtime/state/family-move";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "./presentation";
import { environmentThreadDetails, threadEnvironment } from "./threads";

const atoms = createMovesWhileWorking({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  subagentsAtom: environmentThreadDetails.subagentsSourceAtom,
});
const NO = Atom.make(false);

/** For the menus of the open thread. */
export const useOpenThreadMovesWhileWorking = (ref: ScopedThreadRef | null): boolean =>
  useAtomValue(ref === null ? NO : atoms.openAtom(familyKey(ref)));

/** For a row of a list. Pass null where the answer does not matter, so nothing is worked out. */
export const useListedThreadMovesWhileWorking = (ref: ScopedThreadRef | null): boolean =>
  useAtomValue(ref === null ? NO : atoms.listedAtom(familyKey(ref)));

/** Whether a family move of this listed thread can start now, whatever it is doing. */
export function useFamilyCanMoveNow(thread: EnvironmentThreadShell | null): boolean {
  const isFamily = useAtomValue(
    thread === null
      ? NO
      : atoms.listedAtom(familyKey({ environmentId: thread.environmentId, threadId: thread.id })),
  );
  return thread !== null && isFamily && familyCanStartMove(thread);
}
