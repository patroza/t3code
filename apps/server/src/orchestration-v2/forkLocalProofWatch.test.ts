import { assert, it } from "@effect/vitest";
import type { PullRequestComment, ThreadPullRequestWatch } from "@t3tools/contracts";
import { survivesPush } from "./forkLocalProofWatch.ts";
import { evaluatePullRequestWatch, pullRequestWatchMessage } from "./pullRequestWatch.ts";

const STARTED = "2026-10-02T12:00:00.000Z";
const watch: ThreadPullRequestWatch = {
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};

it("advances past superseded proof edits and ties current proof wakes to the pushed head", () => {
  const headSha = "a".repeat(40);
  const pushed = {
    headSha,
    checks: [],
    mergeability: "mergeable" as const,
    viewer: "agent-user",
    author: null,
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
      checksAlwaysReport: true,
    },
  };
  const proof = (head: string): PullRequestComment => ({
    author: { login: "automation[bot]", name: null, avatarUrl: null },
    createdAt: STARTED,
    url: "https://github.com/o/r/pull/1#proof",
    reviewState: null,
    id: head,
    kind: "issue-comment",
    path: null,
    editedAt: "2026-10-02T12:06:00Z",
    body: [
      "<!-- shop-local-proof v2 -->",
      "**Local proof** withdrawn",
      "<details><summary>Proof data</summary>",
      "```json",
      JSON.stringify({ v: 2, pr: 1, head }),
      "```",
      "</details>",
    ].join("\n"),
  });
  const old = proof(headSha.slice(0, -1) + "b");
  const ignored = evaluatePullRequestWatch(watch, pushed, [old], 0);
  assert.deepEqual(ignored.changes, []);
  assert.equal(ignored.next.remarksThrough, old.editedAt);
  assert.deepEqual(ignored.next.remarkIds, [old.id]);
  assert.equal(ignored.next.wakes, 0);
  const current = proof(headSha);
  const report = evaluatePullRequestWatch(ignored.next, pushed, [old, current], 0);
  assert.isFalse(report.changes.some(survivesPush));
  const message = pullRequestWatchMessage({
    number: 1,
    url: "https://github.com/o/r/pull/1",
    baseBranch: "main",
    headSha,
    report,
  });
  assert.include(message.text, "withdrawn");
  assert.notInclude(message.text, "Proof data");
  const review = {
    ...old,
    kind: "review-comment" as const,
    id: "review",
    body: "Please rename this.",
  };
  const mismatch = { ...old, id: "mismatch", body: "<!-- shop-local-proof-mismatch -->" };
  const malformed = proof("short");
  const mixed = evaluatePullRequestWatch(
    watch,
    pushed,
    [old, current, review, mismatch, malformed],
    0,
  );
  assert.isTrue(mixed.changes.some(survivesPush));
  assert.deepEqual(mixed.changes, [{ kind: "remarks", remarks: [review, mismatch, malformed] }]);
  assert.deepEqual(
    evaluatePullRequestWatch(watch, { ...pushed, headSha: undefined }, [old], 0).changes,
    [{ kind: "remarks", remarks: [old] }],
  );
});
