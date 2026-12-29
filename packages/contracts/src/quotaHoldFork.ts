import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Active provider-account quota hold delaying a delegated run's start. */
export const OrchestrationV2QuotaHold = Schema.Struct({
  account: TrimmedNonEmptyString,
  resetAt: Schema.NullOr(IsoDateTime),
  model: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2QuotaHold = typeof OrchestrationV2QuotaHold.Type;

export const QuotaHoldField = {
  quotaHold: Schema.optional(OrchestrationV2QuotaHold),
} as const;
