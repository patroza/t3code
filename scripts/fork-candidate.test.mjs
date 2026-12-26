import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";

import {
  FORK_CI_WORKFLOW,
  alreadyTested,
  lastGreenCandidate,
  mobileStaticAnalysisRequired,
  needsFullSuite,
  pushReason,
} from "./lib/fork-candidate.mjs";

const REPOSITORY = "patroza/t3code";
const pull = (ref, { labels = [], from = REPOSITORY } = {}) => ({
  labels: labels.map((name) => ({ name })),
  head: { ref, repo: { full_name: from } },
});
const candidate = (sha, conclusion) => ({
  head_sha: sha,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
});

describe("release candidates", () => {
  it("starts at once for a priority label or an upstream sync, and otherwise waits", () => {
    const reason = (...pulls) => pushReason(pulls, REPOSITORY);
    assert.equal(reason(pull("fix/a")), null);
    assert.equal(reason(), null);
    assert.equal(reason(pull("fix/a"), pull("fix/b", { labels: ["release:now"] })), "priority");
    assert.equal(reason(pull("sync/upstream-abc")), "upstream");
    assert.equal(reason(pull("sync/upstream-abc", { from: "mallory/t3code" })), null);
  });

  it("compares with the last green candidate and tests a commit once", () => {
    const runs = [
      candidate("running", null),
      candidate("stopped", "cancelled"),
      candidate("red", "failure"),
      candidate("green", "success"),
      candidate("older", "success"),
    ];
    assert.equal(lastGreenCandidate(runs), "green");
    assert.equal(lastGreenCandidate([]), null);
    assert.equal(alreadyTested(runs, "running"), true);
    assert.equal(alreadyTested(runs, "red"), true);
    assert.equal(alreadyTested(runs, "stopped"), false);
    assert.equal(alreadyTested(runs, "new"), false);
  });

  it("runs the full suite for everything but an ordinary pull request", () => {
    const pr = (headRef, sameRepository = true) =>
      needsFullSuite({ event: "pull_request", headRef, sameRepository });
    assert.equal(pr("fix/a"), false);
    assert.equal(pr("sync/upstream-abc"), true);
    assert.equal(pr("sync/upstream-abc", false), false);
    assert.equal(needsFullSuite({ event: "workflow_dispatch" }), true);
  });

  it("lints mobile sources only for diffs that touch them, and for an unknown diff", () => {
    assert.equal(mobileStaticAnalysisRequired(["apps/web/src/a.ts", "docs/x.md"]), false);
    for (const path of ["apps/mobile/ios/Foo.swift", FORK_CI_WORKFLOW, "pnpm-lock.yaml"]) {
      assert.equal(mobileStaticAnalysisRequired([path]), true, path);
    }
    assert.equal(mobileStaticAnalysisRequired(null), true);
  });
});

// The Test check is what turns skipped jobs into an approved release, so run its real filter.
describe("the required Test check", () => {
  const workflow = NodeFS.readFileSync(new URL(`../${FORK_CI_WORKFLOW}`, import.meta.url), "utf8");
  const script = workflow
    .split("      - name: Require every test job to pass\n")[1]
    .split("        run: |\n")[1]
    .split("\n\n")[0];
  const passes = ({ full, proven, changed, suite, server = suite }) =>
    NodeChildProcess.spawnSync("bash", ["-e", "-c", script], {
      env: {
        ...process.env,
        FULL: String(full),
        PROVEN: String(proven),
        RESULTS: JSON.stringify({
          plan: { result: "success" },
          test_changed: { result: changed },
          test_packages: { result: suite },
          test_mobile: { result: suite },
          test_server: { result: server },
          test_web: { result: suite },
        }),
      },
    }).status === 0;

  it("accepts each planned way to run", () => {
    assert.equal(
      passes({ full: false, proven: false, changed: "success", suite: "skipped" }),
      true,
    );
    assert.equal(passes({ full: true, proven: false, changed: "skipped", suite: "success" }), true);
    assert.equal(passes({ full: true, proven: true, changed: "skipped", suite: "skipped" }), true);
  });

  it("rejects a suite that failed, was cancelled, or skipped without a proof", () => {
    for (const server of ["failure", "cancelled", "skipped"]) {
      const run = { full: true, proven: false, changed: "skipped", suite: "success", server };
      assert.equal(passes(run), false, server);
    }
    assert.equal(
      passes({ full: true, proven: false, changed: "skipped", suite: "skipped" }),
      false,
    );
    for (const changed of ["failure", "skipped"]) {
      assert.equal(passes({ full: false, proven: false, changed, suite: "skipped" }), false);
    }
  });
});

// A listed script changes nothing that is deployed, so its release restarts no server.
describe("scripts the deployment classifier ignores", () => {
  const root = NodeURL.fileURLToPath(new URL("..", import.meta.url));
  const classifier = NodeFS.readFileSync(`${root}/scripts/classify-deployment-diff.sh`, "utf8");
  const listed = classifier.match(/scripts\/(?:lib\/)?(?:[a-z-]+)\.(?:mjs|sh)(?= \||\))/g) ?? [];

  it("classifies paths as its own test expects", () => {
    const test = `${root}/scripts/classify-deployment-diff.test.sh`;
    const result = NodeChildProcess.spawnSync("bash", [test], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  });

  it("exist, and neither the product nor an install uses them", () => {
    assert.isAbove(listed.length, 10);
    const prepare = JSON.parse(NodeFS.readFileSync(`${root}/package.json`, "utf8")).scripts.prepare;
    for (const path of listed) {
      assert.isTrue(NodeFS.existsSync(`${root}/${path}`), path);
      assert.notInclude(prepare, path);
      const name = path.slice(path.lastIndexOf("/") + 1);
      const users = NodeChildProcess.spawnSync(
        "git",
        ["grep", "-lF", `/${name}`, "--", "apps", "packages"],
        { cwd: root, encoding: "utf8" },
      ).stdout;
      assert.equal(users, "", path);
    }
  });
});
