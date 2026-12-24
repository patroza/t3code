/**
 * Post the "Local proof" commit status of a full gate, so a release candidate of that commit can
 * skip the jobs the gate covers.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";
import { FORK_CI_WORKFLOW } from "./fork-candidate.mjs";
import { LOCAL_PROOF_CONTEXT, formatLocalProof } from "./fork-ci-local-proof.mjs";
import { parseRepoSlug } from "./agent-pr-state.mjs";

/**
 * @typedef {(args: string[], opts: { cwd: string }) => { status: number | null, stdout: string, stderr?: string }} Runner
 */

/** @param {string} command @param {NodeJS.ProcessEnv} [extraEnv] @returns {Runner} */
const defaultRun = (command, extraEnv) => (args, opts) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    cwd: opts.cwd,
    env: { ...NodeProcess.env, ...extraEnv },
    shell: false,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/**
 * @param {Runner} run
 * @param {string} cwd
 * @param {string[]} args
 */
const value = (run, cwd, args) => {
  const result = run(args, { cwd });
  if (result.status !== 0) return null;
  const text = String(result.stdout).trim();
  return text.length > 0 ? text : null;
};

/**
 * @param {{ root: string, sha: string, env?: NodeJS.ProcessEnv, machine?: string, runGit?: Runner, runGh?: Runner }} opts
 * @returns {{ repo: string, sha: string, description: string } | { error: string }}
 */
const localProofFor = (opts) => {
  const runGit = opts.runGit ?? defaultRun("git");
  const env = opts.env ?? NodeProcess.env;
  const repo =
    env["T3CODE_FORK_REPOSITORY"]?.trim() ||
    parseRepoSlug(value(runGit, opts.root, ["remote", "get-url", "origin"]));
  if (!repo) return { error: "cannot resolve the origin repository" };
  const tree = value(runGit, opts.root, ["rev-parse", `${opts.sha}^{tree}`]);
  const workflowBlob = value(runGit, opts.root, ["rev-parse", `${opts.sha}:${FORK_CI_WORKFLOW}`]);
  if (!tree || !workflowBlob) return { error: `cannot read the tree of ${opts.sha}` };
  const machine = opts.machine ?? NodeOS.hostname();
  return { repo, sha: opts.sha, description: formatLocalProof({ tree, workflowBlob, machine }) };
};

/**
 * @param {{ root: string, repo: string, sha: string, runGh?: Runner }} opts
 */
const commitExistsOnGitHub = (opts) => {
  const runGh = opts.runGh ?? defaultRun("gh");
  return (
    runGh(["api", "--silent", `repos/${opts.repo}/commits/${opts.sha}`], { cwd: opts.root })
      .status === 0
  );
};

/**
 * Post the proof on `sha`, which must already be on GitHub. `pending` claims the commit.
 * @param {{ root: string, sha: string, state: "pending" | "success" | "failure", env?: NodeJS.ProcessEnv, machine?: string, runGit?: Runner, runGh?: Runner }} opts
 * @returns {{ posted: true, description: string } | { posted: false, reason: string }}
 */
export const postLocalProof = (opts) => {
  const proof = localProofFor(opts);
  if ("error" in proof) return { posted: false, reason: proof.error };
  // Agents' GitHub App tokens read statuses unless the caller asks to write them.
  const runGh = opts.runGh ?? defaultRun("gh", { T3_GITHUB_APP_STATUSES_WRITE: "1" });
  if (!commitExistsOnGitHub({ root: opts.root, repo: proof.repo, sha: proof.sha, runGh })) {
    return { posted: false, reason: `${proof.sha.slice(0, 12)} is not on ${proof.repo} yet` };
  }
  const result = runGh(
    [
      "api",
      "--silent",
      "--method",
      "POST",
      `repos/${proof.repo}/statuses/${proof.sha}`,
      "-f",
      `state=${opts.state}`,
      "-f",
      `context=${LOCAL_PROOF_CONTEXT}`,
      "-f",
      `description=${proof.description}`,
    ],
    { cwd: opts.root },
  );
  if (result.status !== 0) {
    return {
      posted: false,
      reason: String(result.stderr ?? "").trim() || `gh api exited ${result.status}`,
    };
  }
  return { posted: true, description: proof.description };
};
