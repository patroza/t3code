import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

export const githubActionWrites = [
  "pullRequests.setFilesViewed",
  "pullRequests.runAction",
  "pullRequests.update",
  "pullRequests.comment",
  "pullRequests.updateComment",
  "pullRequests.submitReview",
  "pullRequests.replyToThread",
  "pullRequests.setReaction",
  "pullRequests.setThreadResolution",
  "pullRequests.requestReviewers",
  "pullRequests.setLabels",
] as const;
export const githubViewerReads = [
  "pullRequests.activity",
  "pullRequests.threadComments",
  "pullRequests.filesViewed",
  "pullRequests.reviewerCandidates",
  "pullRequests.labelCandidates",
] as const;
export const githubActionMethods = [
  ...githubActionWrites,
  ...githubViewerReads,
  "pullRequests.detail",
] as const;

const fields = { githubActionToken: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)) };
type WithToken<R> =
  R extends Rpc.Rpc<
    infer Tag,
    infer Payload,
    infer Success,
    infer Error,
    infer Middleware,
    infer Requires
  >
    ? Tag extends (typeof githubActionMethods)[number]
      ? Payload extends Schema.Struct<infer Fields>
        ? Rpc.Rpc<Tag, Schema.Struct<Fields & typeof fields>, Success, Error, Middleware, Requires>
        : never
      : R
    : R;

// Extend only viewer-aware payloads. Ordinary PR references also flow to sync and cache keys.
export function makeGitHubAwareGroup<const R extends readonly Rpc.Any[]>(...rpcs: R) {
  const personal = new Set<string>(githubActionMethods);
  const extended = rpcs.map((rpc) => {
    if (!personal.has(rpc._tag)) return rpc;
    const method = rpc as Rpc.Rpc<string, Schema.Struct<Schema.Struct.Fields>>;
    return method.setPayload(Schema.Struct({ ...method.payloadSchema.fields, ...fields }));
  });
  return RpcGroup.make(...extended) as unknown as RpcGroup.RpcGroup<WithToken<R[number]>>;
}
