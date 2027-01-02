/**
 * Steps of the Fork CI (jobs), Fork Candidate (base, report) and Fork Candidate Plan (plan)
 * workflows. `jobs` runs everything when it cannot decide.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import {
  CANDIDATE_WORKFLOW,
  FORK_CI_WORKFLOW,
  alreadyTested,
  lastGreenCandidate,
  mobileStaticAnalysisRequired,
  needsFullSuite,
  pushReason,
} from "./lib/fork-candidate.mjs";
import { awaitLocalProof } from "./lib/fork-ci-local-proof.mjs";

const env = NodeProcess.env;
const RELEASE_BRANCH = "fork/dev";
const SHA = /^[0-9a-f]{40}$/;

const run = (command, args) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error((result.stderr || `${command} ${args.join(" ")} failed`).trim());
  }
  return result.stdout.trim();
};
const git = (...args) => run("git", args);

/** A commit from before fork/dev's history was rewritten is on no branch, so no checkout has it. */
const hasCommit = (sha) => {
  try {
    git("cat-file", "-e", `${sha}^{commit}`);
    return true;
  } catch {
    try {
      git("fetch", "--quiet", "origin", sha);
      return true;
    } catch {
      return false;
    }
  }
};

/** @param {string} path @param {{ method?: string, body?: unknown }} [options] */
const github = async (path, options = {}) => {
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is missing");
  const response = await fetch(
    `${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}${path}`,
    {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub ${options.method ?? "GET"} ${path} failed (${response.status})`);
  }
  return response.status === 204 ? null : response.json();
};

const append = (file, text) =>
  file ? NodeFS.appendFileSync(file, `${text}\n`) : NodeProcess.stdout.write(`${text}\n`);
const output = (values) => {
  for (const [key, value] of Object.entries(values)) append(env.GITHUB_OUTPUT, `${key}=${value}`);
};
const summary = (text) => append(env.GITHUB_STEP_SUMMARY, text);

const candidateRuns = async () => {
  const query = `branch=${encodeURIComponent(RELEASE_BRANCH)}&event=workflow_dispatch&per_page=100`;
  return (await github(`/actions/workflows/${CANDIDATE_WORKFLOW}/runs?${query}`)).workflow_runs;
};

/** @returns {string[] | null} null when the base is unknown */
const changedSince = (base) => {
  try {
    return git("diff", "--name-only", "-z", base, "HEAD").split("\0").filter(Boolean);
  } catch {
    return null;
  }
};

const jobs = async () => {
  const event = env.GITHUB_EVENT_NAME ?? "";
  const full = needsFullSuite({
    event,
    headRef: env.PR_HEAD_REF,
    sameRepository: env.PR_HEAD_REPOSITORY === env.GITHUB_REPOSITORY,
  });
  const base = event === "pull_request" ? "HEAD^1" : env.CANDIDATE_BASE;
  const mobile = mobileStaticAnalysisRequired(base ? changedSince(base) : null);
  let proven = false;
  if (env.CANDIDATE === "true") {
    const decision = await awaitLocalProof({
      statuses: () => github(`/commits/${env.GITHUB_SHA}/statuses?per_page=100`),
      tree: git("rev-parse", "HEAD^{tree}"),
      workflowBlob: git("rev-parse", `HEAD:${FORK_CI_WORKFLOW}`),
      waitMinutes: Number(env.LOCAL_PROOF_WAIT_MINUTES) || 0,
    });
    proven = decision.proven;
    summary(
      decision.proven
        ? `Local proof from ${decision.proof.machine ?? "an unnamed machine"}: Check and every test job skip.`
        : `GitHub runs the full suite: ${decision.reason}.`,
    );
  } else {
    summary(full ? "Full suite." : "Quick checks and the tests beside the changed files.");
  }
  output({ full, local_proof: proven, mobile });
};

const plan = async () => {
  // The dispatch below tests the branch tip, so decide about the tip.
  const sha = (await github(`/git/ref/heads/${RELEASE_BRANCH}`)).object.sha;
  const runs = await candidateRuns();
  let reason = "schedule";
  if (env.GITHUB_EVENT_NAME === "push") {
    const range = hasCommit(env.BEFORE) ? [`${env.BEFORE}..${env.GITHUB_SHA}`] : ["-1", "HEAD"];
    const commits = git("rev-list", "--first-parent", ...range);
    const pulls = [];
    for (const commit of commits.split("\n").filter(Boolean)) {
      pulls.push(...(await github(`/commits/${commit}/pulls`)));
    }
    const why = pushReason(pulls, env.GITHUB_REPOSITORY ?? "");
    if (!why) return summary("No candidate: these merges wait for the schedule.");
    reason = why;
  }
  if (alreadyTested(runs, sha)) {
    return summary(`No candidate: ${sha.slice(0, 12)} already has one.`);
  }
  const base = lastGreenCandidate(runs);
  // Without the base the script would find no change, and nothing would ever be released.
  if (reason === "schedule" && base && hasCommit(base)) {
    // The same script decides what the machines deploy.
    const scope = run("bash", ["scripts/classify-deployment-diff.sh", base, sha]);
    if (/^deploy=false$/m.test(scope)) {
      return summary(`No candidate: nothing since ${base.slice(0, 12)} changes the product.`);
    }
  }
  await github(`/actions/workflows/${CANDIDATE_WORKFLOW}/dispatches`, {
    method: "POST",
    body: { ref: RELEASE_BRANCH, inputs: { reason } },
  });
  summary(`Started a candidate for ${sha.slice(0, 12)} (${reason}).`);
};

const base = async () => output({ sha: lastGreenCandidate(await candidateRuns()) ?? "" });

const report = async () => {
  const from = env.CANDIDATE_BASE ?? "";
  const head = env.GITHUB_SHA ?? "";
  if (!SHA.test(from) || !hasCommit(from))
    return summary(`### ${head.slice(0, 12)} is red\n\nNo earlier green candidate.`);
  const merges = git("log", "--first-parent", "--format=%H %s", `${from}..${head}`).split("\n");
  const lines = [
    `### ${head.slice(0, 12)} is red: nothing is released`,
    "",
    `Merges since the last green candidate ${from.slice(0, 12)}:`,
    "",
    ...merges.map((merge) => `- ${merge.slice(0, 12)} ${merge.slice(41)}`),
  ];
  if (merges.length > 1) {
    const middle = merges[Math.floor(merges.length / 2)].slice(0, 40);
    lines.push(
      "",
      "To halve the range, run the full suite on the middle merge. It never approves a release:",
      "",
      "```sh",
      `gh workflow run fork-ci.yml -R ${env.GITHUB_REPOSITORY} --ref ${RELEASE_BRANCH} -f checkout_ref=${middle}`,
      "```",
    );
  }
  summary(lines.join("\n"));
};

const action = { jobs, plan, base, report }[NodeProcess.argv[2] ?? ""];
if (!action) {
  NodeProcess.stderr.write("usage: fork-candidate.mjs <jobs|plan|base|report>\n");
  NodeProcess.exit(2);
}
try {
  await action();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (action !== jobs) {
    NodeProcess.stderr.write(`${message}\n`);
    NodeProcess.exit(1);
  }
  output({ full: true, local_proof: false, mobile: true });
  summary(`Running everything: ${message}.`);
}
