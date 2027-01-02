import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ThreadFamily } from "../../mcp/ThreadFamilyTool.ts";
import * as FamilyLinks from "./FamilyLinksFork.ts";
import * as LeadHears from "./LeadHearsFork.ts";

/** Fork: one keeper of family links, for moves here and for the tool other machines call. */
export const layer = Layer.effect(
  ThreadFamily,
  Effect.gen(function* () {
    const { receive, isLeaving } = yield* FamilyLinks.FamilyLinks;
    const { receive: hears } = yield* LeadHears.LeadHears;
    return ThreadFamily.of({ receive, isLeaving, hears });
  }),
).pipe(Layer.provideMerge(Layer.merge(FamilyLinks.layer, LeadHears.layer)));
