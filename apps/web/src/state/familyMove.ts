/** Fork: moving a thread with those under it, see client-runtime's familyMove.ts. */
import {
  createFamilyMoves,
  createFamilyMoveServer,
} from "@t3tools/client-runtime/state/family-move";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { threadHandoffEnvironment } from "./threadHandoff";
import { webOutboxByThreadKeyAtom } from "./threadOutboxFork";
import { environmentThreadDetails, threadEnvironment } from "./threads";

export const familyMoves = createFamilyMoves(createFamilyMoveServer(connectionAtomRuntime), {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  subagentsAtom: environmentThreadDetails.subagentsSourceAtom,
  optionsAtom: threadHandoffEnvironment.options,
  linkNamesAtom: peerLinkEnvironment.names,
  outboxKeysAtom: Atom.map(
    webOutboxByThreadKeyAtom,
    (byThread): ReadonlySet<string> => new Set(Object.keys(byThread)),
  ),
  adopt: (registry, target) =>
    runAtomCommand(registry, threadHandoffEnvironment.adopt, target, { reportFailure: false }),
  newId: randomUUID,
});
