// oxlint-disable effecttsgo/node-builtin-import -- Runs the shipped scripts on real repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

const script = (name: string) => NodeURL.fileURLToPath(new URL(name, import.meta.url));
let directory: string;

const run = (command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(command, args, {
    cwd: directory,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      FORK_SEAMS_UPSTREAM_REF: "upstream",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
const git = (...args: ReadonlyArray<string>) => {
  const result = run("git", args);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};
const commit = (files: Record<string, string>, message: string) => {
  for (const [file, content] of Object.entries(files)) {
    NodeFS.writeFileSync(NodePath.join(directory, file), content);
  }
  git("add", ".");
  git("commit", "-qm", message);
  return git("rev-parse", "HEAD");
};
const link = (oldTip: string, newTip: string, ...mayDiffer: ReadonlyArray<string>) =>
  run("bash", [script("./link-rebuilt-history.sh"), oldTip, newTip, ...mayDiffer]);
const linked = (...args: Parameters<typeof link>) => {
  const result = link(...args);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};
/** What Fork Release says about `release` while the branch is at `tip`. */
const accepts = (released: string, release: string, tip: string) =>
  run("bash", [script("./previous-release.sh"), released, release, tip]).status === 0;

let upstream: Record<"first" | "second" | "third", string>;
/** The branch as it grew: `released`, then `tip`. */
let old: Record<"older" | "released" | "tip", string>;

beforeAll(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "link-rebuilt-history-"));
  git("init", "-q", "-b", "upstream");
  const first = commit({ app: "app\n", shared: "one\ntwo\nthree\n" }, "upstream one");
  git("switch", "-qc", "old");
  old = {
    older: commit({ lead: "lead\n" }, "lead"),
    released: commit({ shared: "one\ntwo, fork\nthree\n" }, "shared"),
    tip: commit({ push: "push\n" }, "push"),
  };
  git("switch", "-q", "upstream");
  const second = commit({ app: "app, newer\n" }, "upstream two");
  const third = commit({ shared: "one\ntwo, upstream\nthree\n" }, "upstream three");
  upstream = { first, second, third };
});
afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

/** Everything the fork has, in one commit on another upstream. */
const rebuild = (base: string, files: Record<string, string> = {}) => {
  git("switch", "-q", "--detach", base);
  return commit(
    { lead: "lead\n", shared: "one\ntwo, fork\nthree\n", push: "push\n", ...files },
    "the fork",
  );
};

it.each(["first", "second"] as const)("releases go on after a rebuild on upstream's %s", (base) => {
  const tip = rebuild(upstream[base]);
  const pushed = linked(old.tip, tip);

  expect(git("rev-parse", `${pushed}^{tree}`)).toBe(git("rev-parse", `${tip}^{tree}`));
  expect(git("rev-list", "--first-parent", `${upstream[base]}..${pushed}`).split("\n")).toEqual([
    pushed,
    tip,
  ]);
  expect(accepts(old.released, pushed, pushed)).toBe(true);
  expect(accepts(old.tip, pushed, pushed)).toBe(true);
  // The next version, and the next rebuild.
  git("switch", "-q", "--detach", pushed);
  const next = commit({ later: "later\n" }, "later");
  expect(accepts(old.released, next, next)).toBe(true);
  const again = linked(next, rebuild(upstream.second, { later: "later\n" }));
  expect(accepts(old.released, again, again)).toBe(true);
});

it("is what a rebuild on a newer upstream needs", () => {
  const tip = rebuild(upstream.second);
  expect(accepts(old.released, tip, tip)).toBe(false);
});

it("refuses a rebuild that lost a commit", () => {
  git("switch", "-q", "--detach", upstream.second);
  const tip = commit({ lead: "lead\n", shared: "one\ntwo, fork\nthree\n" }, "without push");
  const result = link(old.tip, tip);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("  push\n");
});

it("refuses a resolved conflict until somebody names the file", () => {
  const tip = rebuild(upstream.third, { shared: "one\ntwo, both\nthree\n" });
  expect(link(old.tip, tip).stderr).toContain("  shared\n");
  expect(link(old.tip, tip, "lead").status).toBe(1);
  const pushed = linked(old.tip, tip, "shared");
  expect(git("log", "-1", "--format=%b", pushed)).toContain("- shared");
  expect(accepts(old.released, pushed, pushed)).toBe(true);
});

it("still refuses a version older than the last one, on either history", () => {
  const tip = rebuild(upstream.second);
  const pushed = linked(old.tip, tip);
  expect(accepts(old.released, old.older, pushed)).toBe(false);
  expect(accepts(pushed, old.tip, pushed)).toBe(false);
  expect(accepts(pushed, tip, pushed)).toBe(false);
  // On the new history, but from before the link.
  expect(accepts(old.released, tip, pushed)).toBe(false);
});
