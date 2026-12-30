/** Fork: moving a thread with those under it, see client-runtime's familyMove.ts. */
import {
  createFamilyMoves,
  createFamilyMoveServer,
} from "@t3tools/client-runtime/state/family-move";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { threadHandoffEnvironment } from "./threadHandoff";
import { environmentThreadDetails, threadEnvironment } from "./threads";
import { queuedThreadKeysAtom } from "./use-thread-outbox";

export const familyMoves = createFamilyMoves(createFamilyMoveServer(connectionAtomRuntime), {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  subagentsAtom: environmentThreadDetails.subagentsSourceAtom,
  optionsAtom: threadHandoffEnvironment.options,
  linkNamesAtom: peerLinkEnvironment.names,
  outboxKeysAtom: queuedThreadKeysAtom,
  adopt: (registry, target) =>
    runAtomCommand(registry, threadHandoffEnvironment.adopt, target, { reportFailure: false }),
  newId: uuidv4,
});
