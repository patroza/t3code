#!/usr/bin/env node
// Fork-only. Fails when a server build, which everybody can download, holds a key, a person's folder,
// a private address, or the building machine's name or folder. Text that the commit or an installed
// package already has is public and doesn't count. Hits are printed shortened: the log is public too.
// Usage: fork-check-server-build.mjs <build folder> [packages folder, default node_modules/.pnpm]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const OCTET = "(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])";
// Inlined fonts and WebAssembly are long base64 text in which any few letters turn up by chance, so
// a key counts only where nothing of that kind touches it. The // of a web address may.
const key = (pattern) =>
  new RegExp(`(?<![A-Za-z0-9+_-]|(?<!:/)/)(?:${pattern})(?![A-Za-z0-9+/=])`, "g");

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----((?:\s+[A-Za-z0-9+/=]+)+)/g;

/** @type {ReadonlyArray<readonly [string, RegExp]>} */
const PATTERNS = [
  ["key", key("sk-ant-[A-Za-z0-9_-]{20,}")],
  ["key", key("sk-[A-Za-z0-9]{32,}|sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}")],
  ["key", key("gh[pousr]_(?:[0-9]+_)?[A-Za-z0-9]{30,}(?:[._-][A-Za-z0-9._-]+)?")],
  ["key", key("github_pat_[A-Za-z0-9_]{40,}")],
  ["key", key("(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}")],
  ["key", key("xox[abeprs]-[0-9A-Za-z-]{10,}|tskey-[a-z]+-[A-Za-z0-9-]{8,}")],
  ["key", key("eyJ[A-Za-z0-9_-]{20,}\\.eyJ[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,}")],
  // Not the end of a longer path, such as an import from "../home/Page".
  ["folder", /(?<![A-Za-z0-9._-])\/(?:home|Users)\/[A-Za-z0-9._-]+/g],
  // Only from the start of a word, or one long line of letters takes minutes.
  ["host name", /(?<![A-Za-z0-9-])(?:[A-Za-z0-9-]+\.)+ts\.net\b/g],
  ["private address", /\bfd7a:115c:a1e0:[0-9a-f:]+/g],
  [
    "private address",
    new RegExp(
      `(?<![0-9.])(?:10\\.${OCTET}|192\\.168|172\\.(?:1[6-9]|2[0-9]|3[01])|` +
        `100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\\.${OCTET}\\.${OCTET}(?!\\.?[0-9])`,
      "g",
    ),
  ],
];

/**
 * Every suspicious text in one file.
 * @param {string} text
 * @param {ReadonlyArray<string>} machine names and folders of the building machine
 * @returns {Map<string, string>} text to kind
 */
export const findSuspicious = (text, machine = []) => {
  const hits = new Map();
  // Source maps and strings write a line break as \n, and a string in a string as \\n. The n is no
  // part of the word behind it.
  const plain = text.replace(/\\+[nrt]/g, "\n");
  // Each line of a private key by itself: BEGIN is in public code, and the next line is the same in
  // many keys. So one line that nobody knows is enough.
  for (const [, body] of plain.matchAll(PRIVATE_KEY)) {
    for (const line of body.split(/[\s=]+/)) if (line.length >= 16) hits.set(line, "key");
  }
  for (const [kind, pattern] of PATTERNS) {
    for (const [hit] of plain.matchAll(pattern)) hits.set(hit, kind);
  }
  for (const value of machine) if (text.includes(value)) hits.set(value, "building machine");
  return hits;
};

/** @param {string} folder @returns {string[]} */
const filesIn = (folder) =>
  NodeFS.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(folder, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });

/**
 * A longer word or address that only begins with the text is not a find. Exit 1 means not found;
 * anything else is a fault, so that a broken search never passes as "public".
 * @param {ReadonlyArray<string>} texts
 * @param {(pattern: string) => readonly [string, ReadonlyArray<string>]} search
 */
const found = (texts, search) =>
  texts.filter((text) => {
    const quoted = text.replace(/[^A-Za-z0-9]/g, "\\$&");
    const [command, args] = search(
      /^[0-9]/.test(text) ? `(?<![0-9.])${quoted}(?!\\.?[0-9])` : `${quoted}(?![A-Za-z0-9])`,
    );
    const result = NodeChildProcess.spawnSync(command, args, {
      encoding: "utf8",
      env: { ...NodeProcess.env, LC_ALL: "C" },
    });
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    throw new Error(`${command} failed: ${result.stderr || result.error}`);
  });

/**
 * @param {{ dist: string, packages: string, repo?: string, machine?: ReadonlyArray<string> }} input
 * @returns {{ files: number, problems: { kind: string, text: string, file: string }[] }}
 */
export const checkServerBuild = ({ dist, packages, repo = ".", machine = [] }) => {
  const files = filesIn(dist);
  if (files.length === 0) throw new Error(`${dist} is empty`);
  if (!NodeFS.statSync(packages).isDirectory()) throw new Error(`${packages} is no folder`);
  const hits = new Map();
  for (const file of files) {
    // latin1 keeps every byte, so text inside WebAssembly and fonts is searched too.
    for (const [text, kind] of findSuspicious(NodeFS.readFileSync(file, "latin1"), machine)) {
      if (!hits.has(text)) hits.set(text, { kind, text, file: NodePath.relative(dist, file) });
    }
  }
  const drop = (texts) => texts.forEach((text) => hits.delete(text));
  drop(
    found([...hits.keys()], (pattern) => [
      "git",
      ["-C", repo, "grep", "-qaP", "-e", pattern, "HEAD", "--"],
    ]),
  );
  drop(found([...hits.keys()], (pattern) => ["grep", ["-rqaP", "-e", pattern, "--", packages]]));
  return { files: files.length, problems: [...hits.values()] };
};

/** @param {string} text */
export const shorten = (text) => `${text.slice(0, 6)}… (${text.length} characters)`;

const main = () => {
  const [dist, packages = "node_modules/.pnpm"] = NodeProcess.argv.slice(2);
  if (!dist) throw new Error("usage: fork-check-server-build.mjs <build folder> [packages folder]");
  const { files, problems } = checkServerBuild({
    dist,
    packages,
    machine: [NodeOS.hostname(), NodeProcess.cwd()],
  });
  for (const { kind, text, file } of problems) {
    console.error(`::error::${kind} in ${file} that is not in the public source: ${shorten(text)}`);
  }
  if (problems.length > 0) NodeProcess.exit(1);
  console.log(`${files} files hold no key, folder, host name or private address of their own.`);
};

if (NodeProcess.argv[1] && import.meta.url === NodeURL.pathToFileURL(NodeProcess.argv[1]).href) {
  main();
}
