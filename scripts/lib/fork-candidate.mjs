/**
 * Decides when fork/dev becomes a release candidate, and which jobs one Fork CI run needs.
 * Node builtins only: the workflows run it before dependencies are installed.
 */

export const FORK_CI_WORKFLOW = ".github/workflows/fork-ci.yml";
export const CANDIDATE_WORKFLOW = "fork-candidate.yml";
export const PRIORITY_LABEL = "release:now";
const SYNC_BRANCH = /^sync\/upstream/;

/**
 * Pull requests run the quick checks and the tests beside their changes. An upstream sync changes
 * hundreds of files and has to be green before it lands, so it runs everything.
 * @param {{ event: string, headRef?: string | null, sameRepository?: boolean }} run
 */
export const needsFullSuite = ({ event, headRef, sameRepository }) =>
  event !== "pull_request" || (sameRepository === true && SYNC_BRANCH.test(headRef ?? ""));

/**
 * @typedef {{ labels?: ReadonlyArray<{ name?: string }>, head?: { ref?: string, repo?: { full_name?: string } | null } }} MergedPullRequest
 */

/**
 * Why a push to fork/dev is released right away, or null when it waits for the schedule.
 * @param {ReadonlyArray<MergedPullRequest>} pullRequests
 * @param {string} repository
 * @returns {"priority" | "upstream" | null}
 */
export const pushReason = (pullRequests, repository) => {
  if (pullRequests.some((pr) => pr.labels?.some((label) => label.name === PRIORITY_LABEL)))
    return "priority";
  const isSync = (/** @type {MergedPullRequest} */ pr) =>
    pr.head?.repo?.full_name === repository && SYNC_BRANCH.test(pr.head?.ref ?? "");
  return pullRequests.some(isSync) ? "upstream" : null;
};

/**
 * @typedef {{ head_sha: string, head_branch?: string, event?: string, status: string, conclusion: string | null }} WorkflowRun
 */

/**
 * The newest candidate that passed. `runs` come newest first.
 * @param {ReadonlyArray<WorkflowRun>} runs
 * @returns {string | null}
 */
export const lastGreenCandidate = (runs) =>
  runs.find((run) => run.status === "completed" && run.conclusion === "success")?.head_sha ?? null;

/**
 * A commit is tested once: a red candidate needs a new commit, or a rerun of its failed jobs.
 * @param {ReadonlyArray<WorkflowRun>} runs
 * @param {string} sha
 */
export const alreadyTested = (runs, sha) =>
  runs.some((run) => run.head_sha === sha && run.conclusion !== "cancelled");

/**
 * Mobile Native Static Analysis lints only apps/mobile's Swift and Kotlin with apps/mobile's
 * Brewfile tools, so only those, its script, the workflow, and root manifests can change its
 * result. A null diff (unknown base) always runs it.
 * @param {ReadonlyArray<string> | null} changedPaths
 */
export const mobileStaticAnalysisRequired = (changedPaths) => {
  if (changedPaths == null) return true;
  return changedPaths.some(
    (path) =>
      path.startsWith("apps/mobile/") ||
      path === "scripts/mobile-native-static-check.ts" ||
      path === FORK_CI_WORKFLOW ||
      path === "package.json" ||
      path === "pnpm-lock.yaml" ||
      path === "pnpm-workspace.yaml",
  );
};
