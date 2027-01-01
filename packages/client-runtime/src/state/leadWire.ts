/**
 * Fork: the subscription options upstream's servers and tests do not know. Off unless an app turns
 * them on in its connection runtime, so that upstream's exact input stays what its tests expect.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class LeadWire extends Context.Reference<boolean>(
  "@t3tools/client-runtime/state/leadWire/LeadWire",
  { defaultValue: () => false },
) {}

export const layerLeadWire = Layer.succeed(LeadWire, true);

/** environmentShells.ts's hook. See shared/src/pullRequestLinkPatch.ts. */
export const linkPatchInput = Effect.map(LeadWire, (on) =>
  on ? { acceptLinkPatches: true as const } : {},
);
