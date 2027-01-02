import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ThreadArrivalParts } from "../../mcp/ThreadImportPartTool.ts";
import * as ThreadArrival from "./ThreadArrivalFork.ts";

/** Fork: one receiver, for the tool that takes the parts and the import that uses them. */
export const layer = Layer.effect(
  ThreadArrivalParts,
  Effect.map(ThreadArrival.ThreadArrival, ({ part }) => ThreadArrivalParts.of({ part })),
).pipe(Layer.provideMerge(ThreadArrival.layer));
