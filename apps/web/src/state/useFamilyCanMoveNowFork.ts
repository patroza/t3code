/** Fork: apart from `movesWhileWorkingFork.ts`, as menus are tested without React. */
import { useAtomValue } from "@effect/atom-react";
import { familyCanStartMove, familyKey } from "@t3tools/client-runtime/state/family-move";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Atom from "effect/reactivity/Atom";

import { useServerConfigs } from "./entities";
import { movesWhileWorkingAtoms } from "./movesWhileWorkingFork";

const NO = Atom.make(false);

/** Whether a family move of this listed thread can start now, whatever it is doing. */
export function useFamilyCanMoveNow(thread: EnvironmentThreadShell | null): boolean {
  const configs = useServerConfigs();
  const isAble =
    thread !== null &&
    configs.get(thread.environmentId)?.environment.capabilities.familyMove === true;
  const isFamily = useAtomValue(
    isAble
      ? movesWhileWorkingAtoms.listedAtom(
          familyKey({ environmentId: thread.environmentId, threadId: thread.id }),
        )
      : NO,
  );
  return thread !== null && isFamily && familyCanStartMove(thread);
}
