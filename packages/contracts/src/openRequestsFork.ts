/** Fork: what a thread asks the user, on its list row, so that opening it does not wait for it. */
import * as Schema from "effect/Schema";

import { RuntimeRequestId } from "./baseSchemas.ts";
import {
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
} from "./providerPolicy.ts";

/** Takes the upstream schemas it repeats, because their module imports this one. */
export const openRequests = <
  Kind extends Schema.Top,
  Capability extends Schema.Top,
  Question extends Schema.Top,
>(
  request: { readonly kind: Kind; readonly responseCapability: Capability },
  question: Question,
) =>
  Schema.Array(
    Schema.Struct({
      id: RuntimeRequestId,
      kind: request.kind,
      /** ISO text, so that a row reads the same in its stored and its wire form. */
      createdAt: Schema.String,
      responseCapability: request.responseCapability,
      questions: Schema.optional(Schema.Array(question)),
      responseMode: Schema.optional(Schema.Literal("message")),
      prompt: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
      fullAccessOverride: Schema.optional(ProviderApprovalFullAccessOverride),
      appName: Schema.optional(Schema.String),
      pushHooks: Schema.optional(ProviderApprovalPushHooks),
      options: Schema.optional(Schema.Array(ProviderApprovalOption)),
    }),
  );
