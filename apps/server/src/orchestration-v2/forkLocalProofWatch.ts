import type { PullRequestComment } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const fullSha = /^[a-f0-9]{40}$/i;
const decodeProof = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ v: Schema.Literal(2), head: Schema.String })),
);

function localProofHead(remark: PullRequestComment) {
  if (remark.kind !== "issue-comment" || !remark.body.startsWith("<!-- shop-local-proof v2 -->")) {
    return undefined;
  }
  const block = /^```json\r?\n([\s\S]*?)\r?\n```/m.exec(remark.body)?.[1];
  if (block === undefined) return undefined;
  const proof = decodeProof(block);
  return Option.isSome(proof) && fullSha.test(proof.value.head)
    ? proof.value.head.toLowerCase()
    : undefined;
}

export function watchRemarkChanges(
  remarks: ReadonlyArray<PullRequestComment>,
  headSha: string | undefined,
) {
  const ordinary: Array<PullRequestComment> = [];
  const proofs: Array<PullRequestComment> = [];
  const current = headSha?.toLowerCase();
  for (const remark of remarks) {
    const head = localProofHead(remark);
    if (head === undefined || !current || !fullSha.test(current)) ordinary.push(remark);
    else if (head === current)
      proofs.push({ ...remark, body: remark.body.split("\n")[1] ?? remark.body });
  }
  // One queued wake has one head stamp per PR. A push must never discard
  // a review alongside a proof, or carry old proof into a durable reply.
  if (ordinary.length > 0) return [{ kind: "remarks", remarks: ordinary }] as const;
  if (proofs.length === 0) return [];
  return [{ kind: "remarks", remarks: proofs, headScoped: true }] as const;
}

export function survivesPush(change: { readonly kind: string; readonly headScoped?: true }) {
  return change.kind === "remarks" && !change.headScoped;
}
