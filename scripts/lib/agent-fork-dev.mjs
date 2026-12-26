/**
 * fork/dev helpers for the agent ship gate.
 *
 * Draft / no-PR pushes lint+format only the files changed against fork/dev.
 * Publishing requires HEAD to merge into the current fork/dev tip without conflicts.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

export const FORK_DEV_REFS = ["origin/fork/dev", "fork/dev"];

const defaultRunGit = (args, opts) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    encoding: "utf8",
    cwd: opts.cwd,
    shell: false,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/**
 * @param {{ cwd?: string; runGit?: (args: string[], opts: { cwd: string }) => { status: number | null, stdout: string } }} [opts]
 * @returns {string | null}
 */
export const resolveForkDevRef = (opts = {}) => {
  const cwd = opts.cwd ?? NodeProcess.cwd();
  const runGit = opts.runGit ?? defaultRunGit;
  for (const ref of FORK_DEV_REFS) {
    const result = runGit(["rev-parse", "--verify", ref], { cwd });
    if ((result.status ?? 1) === 0) return ref;
  }
  return null;
};

/**
 * List files changed since the fork/dev merge base, falling back to HEAD when that ref is absent.
 * @param {{ cwd?: string; runGit?: (args: string[], opts: { cwd: string }) => { status: number | null, stdout: string } }} [opts]
 * @returns {string[]}
 */
export const listChangedFilesAgainstForkDev = (opts = {}) => {
  const cwd = opts.cwd ?? NodeProcess.cwd();
  const runGit = opts.runGit ?? defaultRunGit;
  const ref = resolveForkDevRef({ cwd, runGit });
  const result = (() => {
    if (!ref) {
      return runGit(
        ["diff-tree", "--no-commit-id", "--name-only", "--diff-filter=ACMR", "-r", "HEAD"],
        { cwd },
      );
    }
    const mergeBase = runGit(["merge-base", "HEAD", ref], { cwd });
    const base = String(mergeBase.stdout ?? "").trim();
    if ((mergeBase.status ?? 1) !== 0 || !base) {
      return runGit(
        ["diff-tree", "--no-commit-id", "--name-only", "--diff-filter=ACMR", "-r", "HEAD"],
        { cwd },
      );
    }
    return runGit(["diff", "--name-only", "--diff-filter=ACMR", `${base}..HEAD`], { cwd });
  })();
  if ((result.status ?? 1) !== 0) return [];
  return String(result.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
};

/**
 * Exclude vendored references from lint argv to avoid E2BIG; the linter ignores them anyway.
 * @param {string} file
 * @returns {boolean}
 */
export const isIgnoredVendorPath = (file) => {
  const normalized = file.replaceAll("\\", "/");
  return (
    normalized === ".repos" || normalized.startsWith(".repos/") || normalized.includes("/.repos/")
  );
};

/**
 * @param {Parameters<typeof listChangedFilesAgainstForkDev>[0]} [opts]
 * @returns {string[]}
 */
export const filesForChangedShipCheck = (opts = {}) =>
  listChangedFilesAgainstForkDev(opts).filter((file) => !isIgnoredVendorPath(file));

/**
 * A branch behind fork/dev is fine; only one that conflicts with it must merge fork/dev first.
 * @param {{ cwd?: string; runGit?: (args: string[], opts: { cwd: string }) => { status: number | null, stdout: string }; fetch?: boolean }} [opts]
 * @returns {{ ok: true, ref: string, behind: boolean } | { ok: false, detail: string }}
 */
export const assertMergesCleanlyWithForkDev = (opts = {}) => {
  const cwd = opts.cwd ?? NodeProcess.cwd();
  const runGit = opts.runGit ?? defaultRunGit;
  if (opts.fetch !== false) {
    runGit(["fetch", "origin", "fork/dev"], { cwd });
  }
  const ref = resolveForkDevRef({ cwd, runGit });
  if (!ref) {
    return { ok: false, detail: "cannot resolve origin/fork/dev (fetch it, then retry)" };
  }
  const ancestor = runGit(["merge-base", "--is-ancestor", ref, "HEAD"], { cwd });
  if ((ancestor.status ?? 1) === 0) return { ok: true, ref, behind: false };
  // Exit 1 means conflicts; anything else is a git failure, reported as such.
  const merge = runGit(["merge-tree", "--write-tree", "--no-messages", "HEAD", ref], { cwd });
  if (merge.status === 0) return { ok: true, ref, behind: true };
  return {
    ok: false,
    detail:
      merge.status === 1
        ? `HEAD conflicts with ${ref} — merge latest fork/dev and resolve the conflicts before publishing`
        : `cannot test a merge of HEAD into ${ref} (git merge-tree failed)`,
  };
};
