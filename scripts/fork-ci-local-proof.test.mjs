import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";

import { CI_PARITY_STEPS, TEST_STEPS } from "./agent-pre-push.mjs";
import { postLocalProof } from "./lib/agent-local-proof.mjs";
import {
  LOCAL_PROOF_ACTOR,
  LOCAL_PROOF_CONTEXT,
  LOCAL_PROOF_VERSION,
  awaitLocalProof,
  formatLocalProof,
  localProofDecision,
  parseLocalProof,
} from "./lib/fork-ci-local-proof.mjs";
import { FORK_CI_WORKFLOW } from "./lib/fork-candidate.mjs";

const TREE = "d77ff0e87b5b9335cd2008b27f19b78ac1fa2295";
const OTHER_TREE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BLOB = "9145e9bd028d6a07302c8f7a99d02cc33f528229";
const OTHER_BLOB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA = "27069e6cd29b922ac193f810deca35bf1157c349";

const status = (patch = {}) => ({
  context: LOCAL_PROOF_CONTEXT,
  state: "success",
  description: formatLocalProof({ tree: TREE, workflowBlob: BLOB, machine: "devbox" }),
  creator: { login: LOCAL_PROOF_ACTOR },
  ...patch,
});

const decide = (statuses, patch = {}) =>
  localProofDecision({ statuses, tree: TREE, workflowBlob: BLOB, ...patch });

describe("local proof", () => {
  it("round-trips tree, workflow blob, version, and a sanitized machine name", () => {
    const description = formatLocalProof({
      tree: TREE,
      workflowBlob: BLOB,
      machine: "pat's box",
    });
    assert.isAtMost(description.length, 140);
    assert.deepStrictEqual(parseLocalProof(description), {
      version: LOCAL_PROOF_VERSION,
      tree: TREE,
      workflowBlob: BLOB,
      machine: "pat-s-box",
    });
    assert.equal(parseLocalProof(`tree ${TREE} workflow ${BLOB}`), null);
  });

  const reason = (statuses, patch) => {
    const decision = decide(statuses, patch);
    return decision.proven ? null : decision.reason;
  };

  it("counts only our App's proof of this tree, workflow, and format", () => {
    assert.equal(reason([status()]), null);
    assert.equal(reason([status()], { tree: OTHER_TREE }), "local proof is for another tree");
    assert.equal(
      reason([status()], { workflowBlob: OTHER_BLOB }),
      "local proof is for another fork-ci.yml",
    );
    assert.notEqual(reason([status({ description: `v1 tree ${TREE} workflow ${BLOB}` })]), null);
    for (const login of ["patroza", "github-actions[bot]", "mallory"]) {
      assert.equal(reason([status({ creator: { login } })]), "no local proof", login);
    }
  });

  it("lets a newer failure revoke a proof, but nobody else's", () => {
    assert.equal(reason([status({ state: "failure" }), status()]), "latest local proof is failure");
    const stranger = status({ state: "failure", creator: { login: "mallory" } });
    assert.equal(reason([stranger, status()]), null);
  });

  const waitFor = async (timeline, waitMinutes) => {
    let minute = 0;
    const decision = await awaitLocalProof({
      statuses: async () => timeline(minute),
      tree: TREE,
      workflowBlob: BLOB,
      waitMinutes,
      now: () => minute * 60_000,
      sleep: async (ms) => {
        minute += ms / 60_000;
      },
    });
    return { proven: decision.proven, minute };
  };

  it("waits long only for a machine that claimed the commit", async () => {
    const pending = [status({ state: "pending" })];
    assert.deepStrictEqual(await waitFor(() => [], 0), { proven: false, minute: 0 });
    assert.deepStrictEqual(await waitFor(() => [], 20), { proven: false, minute: 3 });
    assert.deepStrictEqual(await waitFor(() => pending, 20), { proven: false, minute: 20 });
    assert.deepStrictEqual(await waitFor((at) => (at < 12 ? pending : [status()]), 20), {
      proven: true,
      minute: 12,
    });
    assert.deepStrictEqual(
      await waitFor((at) => (at < 5 ? pending : [status({ state: "failure" })]), 20),
      { proven: false, minute: 5 },
    );
  });
});

describe("posting a local proof", () => {
  const runGit = (args) => {
    const key = args.join(" ");
    if (key === "remote get-url origin")
      return { status: 0, stdout: "git@github.com:patroza/t3code.git\n" };
    if (key === `rev-parse ${SHA}^{tree}`) return { status: 0, stdout: `${TREE}\n` };
    if (key === `rev-parse ${SHA}:${FORK_CI_WORKFLOW}`) return { status: 0, stdout: `${BLOB}\n` };
    return { status: 1, stdout: "" };
  };
  const post = (known) => {
    const calls = [];
    const result = postLocalProof({
      root: "/r",
      sha: SHA,
      state: "pending",
      env: {},
      machine: "devbox",
      runGit,
      runGh: (args) => {
        calls.push(args);
        return { status: known ? 0 : 1, stdout: "" };
      },
    });
    return { result, sent: calls.find((args) => args.includes("POST")) };
  };

  it("posts the state on the exact commit with tree and workflow", () => {
    const { result, sent } = post(true);
    assert.equal(result.posted, true);
    assert.include(sent, `repos/patroza/t3code/statuses/${SHA}`);
    assert.include(sent, "state=pending");
    assert.include(sent, `context=${LOCAL_PROOF_CONTEXT}`);
    assert.include(
      sent,
      `description=${formatLocalProof({ tree: TREE, workflowBlob: BLOB, machine: "devbox" })}`,
    );
  });

  it("does not post on a commit GitHub does not have", () => {
    const { result, sent } = post(false);
    assert.equal(result.posted, false);
    assert.equal(sent, undefined);
  });
});

// A local proof skips Check and Test Packages, so every command they run must be one the full
// gate runs too. When this fails, add the step to CI_PARITY_STEPS and bump LOCAL_PROOF_VERSION.
describe("local gate covers the jobs a proof skips", () => {
  const workflow = NodeFS.readFileSync(
    NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..", FORK_CI_WORKFLOW),
    "utf8",
  );
  const jobRuns = (jobId) => {
    const start = workflow.indexOf(`\n  ${jobId}:\n`);
    assert.notEqual(start, -1, jobId);
    const next = workflow.slice(start + 1).search(/\n {2}[a-z_]+:\n/);
    const body = next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
    return [...body.matchAll(/\n {8}run: (?!\|)(.+)/g)].map((match) => match[1].trim());
  };
  // Covered by the gate's own vpr check / TEST_STEPS, its committed PR asset
  // check, or machine setup a developer box already has.
  const coveredElsewhere = [
    "vpr check",
    "sudo apt-get update && sudo apt-get install -y libsecret-1-dev pkg-config",
    "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0",
  ];
  const quote = (arg) => (arg.startsWith("!") ? `'${arg}'` : arg);
  const parity = new Set(
    [...CI_PARITY_STEPS, ...TEST_STEPS].map(([, args]) => args.map(quote).join(" ")),
  );

  it.each(["check", "test_packages"])("mirrors every %s step", (jobId) => {
    const runs = jobRuns(jobId);
    assert.isAbove(runs.length, 0);
    for (const command of runs) {
      assert.ok(
        parity.has(command) || coveredElsewhere.includes(command),
        `${jobId} runs "${command}", which the local gate does not`,
      );
    }
  });

  it.each(["test_mobile", "test_server", "test_web"])("runs every %s suite unsharded", (jobId) => {
    const suites = jobRuns(jobId)
      .filter((command) => command.startsWith("vp "))
      .map((command) => command.replace(/ --shard .*$/, ""));
    assert.isAbove(suites.length, 0);
    for (const command of suites) {
      assert.ok(parity.has(command), `${jobId} runs "${command}", which the local gate does not`);
    }
  });

  it("skips exactly the locally provable jobs on a local proof", () => {
    const gated = [
      ...workflow.matchAll(
        /\n {2}([a-z_]+):\n(?:(?!\n {2}[a-z_]+:\n)[\s\S])*?local_proof != 'true'/g,
      ),
    ].map((match) => match[1]);
    assert.deepStrictEqual(gated, [
      "check",
      "test_packages",
      "test_mobile",
      "test_server",
      "test_web",
    ]);
  });
});
