import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import { checkServerBuild, findSuspicious, shorten } from "./fork-check-server-build.mjs";

// Put together here, so that this file never holds a whole one: what the commit says is public.
const TOKEN = ["gh", "s_", "a1B2".repeat(9)].join("");
const ADDRESS = ["100", "101", "7", "9"].join(".");
const HOST = ["devbox", "tail12ab", "ts", "net"].join(".");
const FOLDER = ["", "home", "somebody"].join("/");
const HEADER = ["-----BEGIN OPENSSH", "PRIVATE", "KEY-----"].join(" ");
const KEY_BODY = ["b3BlbnNzaC1r", "ZXktdjEA"].join("");
const SECOND_LINE = ["c2Vjb25k", "IGxpbmU5"].join("");

let root;
const write = (path, text) => {
  const file = NodePath.join(root, path);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};
const git = (...args) => {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
};
const check = (patch = {}) =>
  checkServerBuild({
    repo: root,
    dist: NodePath.join(root, "dist"),
    packages: NodePath.join(root, "packages"),
    ...patch,
  }).problems.map(({ kind, file }) => `${kind}: ${file}`);

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-build-"));
  write("source.ts", `const example = '10.0.0.5';\nconst header = '${HEADER}';\n`);
  write("packages/some-package/index.js", "metadata('100.100.100.200')\n");
  write("dist/bin.mjs", "example('10.0.0.5'); metadata('100.100.100.200'); version('10.72.61');\n");
  git("init", "--quiet");
  git("add", "source.ts");
  git("commit", "--quiet", "--no-verify", "-m", "source");
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

describe("the check before the server build is uploaded", () => {
  it("passes what the commit or a package already says", () => {
    assert.deepStrictEqual(check(), []);
  });

  it("finds a key, a private address, a host name and a folder, in any file", () => {
    for (const [kind, text] of [
      ["key", TOKEN],
      ["key", `${HEADER}\n${KEY_BODY}`],
      ["key", `${HEADER}\\n${KEY_BODY}`],
      ["key", `${HEADER}\\\\n${KEY_BODY}`],
      ["private address", `It runs on ${ADDRESS}.`],
      ["key", `first line\\n${TOKEN}`],
      ["key", `https://${TOKEN}@github.com/a/b`],
      ["host name", `*.${HOST}`],
      ["key", ["gh", "s_123456_", "a1B2".repeat(9), ".c3_d4-e5"].join("")],
      ["key", ["sk", "-proj-", "a1_B2-".repeat(8), "x"].join("")],
      ["private address", ADDRESS],
      ["private address", ["fd7a", "115c", "a1e0", "", "1234"].join(":")],
      ["host name", HOST],
      ["folder", FOLDER],
    ]) {
      write("dist/client/assets/a.wasm", Buffer.from(`\0\xff"${text}"\0`, "latin1"));
      assert.deepStrictEqual(check(), [`${kind}: client/assets/a.wasm`], kind);
    }
  });

  it("tells an address and a folder from longer ones that are public", () => {
    write(
      "source.ts",
      `const mine = ['${ADDRESS}1', '${ADDRESS}.1', '1${ADDRESS}', '${FOLDER}else'];\n`,
    );
    git("commit", "--quiet", "--no-verify", "-am", "look-alikes");
    write("dist/bin.mjs", `'${ADDRESS}' '${FOLDER}'`);
    assert.sameMembers(check(), ["private address: bin.mjs", "folder: bin.mjs"]);
  });

  it("finds a private key that begins like a public one", () => {
    write("source.ts", `const example = \`${HEADER}\n${KEY_BODY}\n\`;\n`);
    git("commit", "--quiet", "--no-verify", "-am", "an example key");
    write("dist/bin.mjs", `${HEADER}\\n${KEY_BODY}\\n`);
    assert.deepStrictEqual(check(), []);
    write("dist/bin.mjs", `${HEADER}\\n${KEY_BODY}\\n${SECOND_LINE}==\\n`);
    assert.deepStrictEqual(check(), ["key: bin.mjs"]);
  });

  it("does not take public text for private because of what stands before or after it", () => {
    const text = `import "../home/Page"; "http://localhost:3000/home/alice"; "*.${HOST}"; "10.0.0.5a"; "~/home/x"`;
    write("source.ts", text);
    git("commit", "--quiet", "--no-verify", "-am", "neighbours");
    write("dist/bin.mjs", text);
    assert.deepStrictEqual(check(), []);
    write("dist/bin.mjs", `import "../home/Other"; "src/home/Other.tsx"`);
    assert.deepStrictEqual(check(), []);
  });

  it("finds the building machine's own name and folder", () => {
    write("dist/client/index.html", "built on runner-4711");
    assert.deepStrictEqual(check(), []);
    assert.deepStrictEqual(check({ machine: ["runner-4711"] }), [
      "building machine: client/index.html",
    ]);
  });

  it("counts a file only once it is committed", () => {
    write("source.ts", `const mine = '${ADDRESS}';\n`);
    write("dist/bin.mjs", ADDRESS);
    assert.deepStrictEqual(check(), ["private address: bin.mjs"]);
    git("commit", "--quiet", "--no-verify", "-am", "public now");
    assert.deepStrictEqual(check(), []);
  });

  it("skips letters inside base64 data and version numbers", () => {
    const chance = ["AKIA", "RBLUEAQQAQBSAESQ"].join("");
    assert.equal(findSuspicious(`"${chance}"`).size, 1);
    assert.equal(findSuspicious(`AAAA${chance}AAAA 10.72.61 10.852.923.1 10.1.2.3.4`).size, 0);
  });

  it("gets through one very long line", () => {
    // From every letter to the end of the line, this would take 10 minutes.
    assert.equal(findSuspicious("a".repeat(1_000_000)).size, 0);
  });

  it("fails when it cannot look, instead of passing", () => {
    assert.throws(() => check({ dist: NodePath.join(root, "missing") }));
    assert.throws(() => check({ packages: NodePath.join(root, "missing") }));
    write("dist/bin.mjs", ADDRESS);
    assert.throws(() => check({ repo: NodePath.join(root, "missing") }), /git failed/);
    NodeFS.mkdirSync(NodePath.join(root, "empty"));
    assert.throws(() => check({ dist: NodePath.join(root, "empty") }), /is empty/);
  });

  it("runs before the upload, and no commit is approved without the build", () => {
    const workflow = NodeFS.readFileSync(
      new URL("../.github/workflows/fork-candidate.yml", import.meta.url),
      "utf8",
    );
    const job = workflow.split("\n  server_build:\n")[1].split("\n  report:\n")[0];
    const steps = job.split("\n      - name: ").slice(1);
    const at = (text) => steps.findIndex((step) => step.includes(text));
    assert.isAbove(at("node scripts/fork-check-server-build.mjs apps/server/dist"), at("tar "));
    assert.equal(at("actions/upload-artifact@"), steps.length - 1);
    // With `archive: false`, `overwrite` deletes what `name` says, but the upload is named after the file.
    assert.include(job, "name: t3-server-${{ github.sha }}.tar.gz\n");
    assert.include(job, 't3-server-$(git rev-parse HEAD).tar.gz"');
    assert.notInclude(job, "secrets.");
    assert.notMatch(job, /continue-on-error|\bif:|: write/);
    assert.include(workflow.split("\n  release:\n")[1], "needs: [suite, server_build]");
    // The machines run what this job makes, so nobody may change its actions by moving a tag.
    const actions = [...job.matchAll(/\buses:(.*)/g)].map(([, action]) => action);
    assert.equal(actions.length, 3);
    for (const action of actions) assert.match(action, /^ [\w-]+\/[\w-]+@[0-9a-f]{40} # v[\d.]+$/);
  });

  it("prints a hit shortened", () => {
    assert.equal(shorten(TOKEN), `${TOKEN.slice(0, 6)}… (${TOKEN.length} characters)`);
  });
});
