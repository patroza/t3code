import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ThreadFamily } from "../../mcp/ThreadFamilyTool.ts";
import * as FamilyLinks from "./FamilyLinksFork.ts";

/** Fork: one keeper of family links, for moves here and for the tool other machines call. */
export const layer = Layer.effect(
  ThreadFamily,
  Effect.map(FamilyLinks.FamilyLinks, ({ receive, isLeaving }) =>
    ThreadFamily.of({ receive, isLeaving }),
  ),
).pipe(Layer.provideMerge(FamilyLinks.layer));
