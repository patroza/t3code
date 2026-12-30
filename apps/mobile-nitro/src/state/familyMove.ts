/** Fork: moving a thread with those under it, see client-runtime's familyMove.ts. */
import {
  createFamilyMoves,
  createFamilyMoveServer,
} from "@t3tools/client-runtime/state/family-move";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentPresentations } from "./environments.ts";
import { peerLinkEnvironment, threadHandoffEnvironment } from "./peerLinks.ts";
import { threadOutboxAtom } from "./threadOutbox.ts";
import { environmentThreadDetails, threadEnvironment } from "./threads.ts";

export const familyMoves = createFamilyMoves(createFamilyMoveServer(connectionAtomRuntime), {
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  subagentsAtom: environmentThreadDetails.subagentsSourceAtom,
  optionsAtom: threadHandoffEnvironment.options,
  linkNamesAtom: peerLinkEnvironment.names,
  outboxKeysAtom: Atom.map(
    threadOutboxAtom,
    (entries): ReadonlySet<string> =>
      new Set(
        entries.flatMap(({ environmentId, threadId }) =>
          threadId === undefined ? [] : [threadKey({ environmentId, threadId })],
        ),
      ),
  ),
  adopt: (registry, target) =>
    runAtomCommand(registry, threadHandoffEnvironment.adopt, target, { reportFailure: false }),
  newId: randomUUID,
});
