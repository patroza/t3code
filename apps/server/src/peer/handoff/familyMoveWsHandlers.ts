/** Fork: the RPC handlers of family moves, spread into the server's (ws.ts). */
import { FAMILY_MOVE_WS_METHODS } from "@t3tools/contracts/familyMoveRpc";
import * as Effect from "effect/Effect";

import type { FamilyMove } from "./FamilyMoveFork.ts";

type Service = FamilyMove["Service"];

export const familyMoveWsHandlers = (move: Service) => ({
  [FAMILY_MOVE_WS_METHODS.inspect]: (input: Parameters<Service["inspect"]>[0]) =>
    move.inspect(input),
  [FAMILY_MOVE_WS_METHODS.start]: (input: Parameters<Service["start"]>[0]) =>
    Effect.as(move.start(input), {}),
  [FAMILY_MOVE_WS_METHODS.stop]: ({ id }: { readonly id: string }) => Effect.as(move.stop(id), {}),
  [FAMILY_MOVE_WS_METHODS.stopTurns]: ({ id }: { readonly id: string }) =>
    Effect.as(move.stopTurns(id), {}),
  [FAMILY_MOVE_WS_METHODS.retry]: (input: Parameters<Service["retry"]>[0]) =>
    Effect.as(move.retry(input), {}),
  [FAMILY_MOVE_WS_METHODS.subscribe]: () => move.changes,
});

export const familyMoveRpcAggregates = {
  [FAMILY_MOVE_WS_METHODS.inspect]: "orchestration-v2",
  [FAMILY_MOVE_WS_METHODS.start]: "orchestration-v2",
  [FAMILY_MOVE_WS_METHODS.stop]: "orchestration-v2",
  [FAMILY_MOVE_WS_METHODS.stopTurns]: "orchestration-v2",
  [FAMILY_MOVE_WS_METHODS.retry]: "orchestration-v2",
  [FAMILY_MOVE_WS_METHODS.subscribe]: "orchestration-v2",
} as const;
