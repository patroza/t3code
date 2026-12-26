// oxlint-disable effecttsgo/node-builtin-import -- Runs the shipped release guard on real repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

const script = NodeURL.fileURLToPath(new URL("./previous-release.sh", import.meta.url));
let directory: string;

const run = (command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(command, args, {
    cwd: directory,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: directory,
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
const commit = (content: string, message: string) => {
  NodeFS.writeFileSync(NodePath.join(directory, "app"), content);
  git("add", "app");
  git("commit", "--allow-empty", "-qm", message);
  return git("rev-parse", "HEAD");
};
const previous = (released: string, release: string) => {
  const { status, stdout } = run("bash", [script, released, release, "main"]);
  return status === 0 ? stdout.trim() : "refused";
};

let old: Record<"first" | "second" | "reverted", string>;
let now: Record<"first" | "second" | "reverted" | "next", string>;

beforeAll(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "previous-release-"));
  git("init", "-q", "-b", "main");
  const start = commit("start", "start");
  git("switch", "-qc", "old");
  // The last one takes the second back, so it has the content of the first.
  old = {
    first: commit("one", "old one"),
    second: commit("two", "old two"),
    reverted: commit("one", "old revert"),
  };
  git("switch", "-q", "main");
  git("reset", "-q", "--hard", start);
  now = {
    first: commit("one", "new one"),
    second: commit("two", "new two"),
    reverted: commit("one", "new revert"),
    next: commit("three", "new three"),
  };
});
afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

it("compares with the released commit itself while the history goes on", () => {
  expect(previous(now.second, now.next)).toBe(now.second);
});

it("compares with the commit of the same content after the history was rewritten", () => {
  expect(previous(old.second, now.next)).toBe(now.second);
  expect(previous(old.second, now.second)).toBe(now.second);
});

it("refuses a release older than the last one, before and after a rewrite", () => {
  expect(previous(now.next, now.second)).toBe("refused");
  expect(previous(old.second, now.first)).toBe("refused");
});

it("is not fooled by an older commit that a revert has the content of", () => {
  expect(previous(now.reverted, now.second)).toBe("refused");
  expect(previous(old.reverted, now.second)).toBe("refused");
  expect(previous(old.reverted, now.next)).toBe(now.reverted);
});

it("refuses when the new history never had the released content", () => {
  git("switch", "-qc", "lost", old.second);
  const lost = commit("lost", "lost in the rewrite");
  git("switch", "-q", "main");
  expect(previous(lost, now.next)).toBe("refused");
  expect(previous("0".repeat(39) + "1", now.next)).toBe("refused");
});
