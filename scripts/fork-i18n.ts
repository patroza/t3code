#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot catalog tool; synchronous Node APIs keep it small.
// Fork-only. Fork UI strings live in each app's `src/i18n/fork-translations/`, so upstream's
// catalogs stay byte-identical to upstream. A key belongs to the fork when upstream's en.json
// lacks it. `generate` (an app's `i18n:generate`) writes only the fork catalogs; `check` (root
// `i18n:check`) replaces scripts/i18n-check.ts and validates both layers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const GT_GENERATE = [process.execPath, "node_modules/gt/bin/main.js", "generate"] as const;

type Catalog = Record<string, unknown>;
const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const writeJson = (file: string, value: unknown) =>
  NodeFS.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const missingFrom = (from: Catalog, catalog: Catalog) =>
  Object.keys(from).filter((key) => !Object.hasOwn(catalog, key));
// JSX entries (`<T>`) are arrays and objects, so values compare by their JSON text.
const sameText = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const isVariable = (part: unknown): part is [string] =>
  Array.isArray(part) && part.length === 1 && typeof part[0] === "string";
/** GT v12 writes `"Source {value0}"` as `["Source ", ["value0"]]`; both normalize to the former. */
const plainText = (value: unknown) =>
  Array.isArray(value)
    ? value
        .map((part) =>
          typeof part === "string"
            ? part
            : isVariable(part)
              ? `{${part[0]}}`
              : JSON.stringify(part),
        )
        .join("")
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

/** Gives a translation moved to a new key that key's English shape; undefined when it can't. */
export const carryTranslation = (translation: unknown, english: unknown): unknown => {
  if (!Array.isArray(english) || typeof translation !== "string") return translation;
  if (!/^(?:[^{}]|\{\w+\})*$/.test(translation)) return undefined;
  return translation
    .split(/\{(\w+)\}/)
    .map((part, index) => (index % 2 === 1 ? [part] : part))
    .filter((part) => part !== "");
};

/**
 * Pairs each new fork key with the stale key whose English matches once normalized, so a GT
 * upgrade that changes message hashes keeps translations. Texts shared by several keys stay unpaired.
 */
export const rekeyFork = (previous: Catalog, next: Catalog) => {
  const byText = new Map<string, { stale: string[]; added: string[] }>();
  const entry = (text: unknown) => {
    const key = plainText(text);
    const found = byText.get(key) ?? { stale: [], added: [] };
    byText.set(key, found);
    return found;
  };
  for (const key of missingFrom(previous, next)) entry(previous[key]).stale.push(key);
  for (const key of missingFrom(next, previous)) entry(next[key]).added.push(key);
  const moves = new Map<string, string>();
  const ambiguous: string[] = [];
  for (const [text, { stale, added }] of byText) {
    const [from] = stale;
    const [to] = added;
    if (from === undefined || to === undefined) continue;
    if (stale.length === 1 && added.length === 1) moves.set(to, from);
    else ambiguous.push(`${stale.join(", ")} -> ${added.join(", ")} ${JSON.stringify(text)}`);
  }
  return { moves, ambiguous };
};

const root = NodePath.resolve(import.meta.dirname, "..");

interface App {
  readonly app: string;
  readonly appDir: string;
  readonly defaultLocale: string;
  readonly locales: readonly string[];
  readonly upstreamDir: string;
  readonly forkDir: string;
  readonly generated: Catalog;
}

/** Runs the same scan as `gt generate`, writing only the source catalog to a temp dir. */
const scanApp = (app: string): App => {
  const [command, ...args] = GT_GENERATE;
  const appDir = NodePath.join(root, app);
  const config = readJson(NodePath.join(appDir, "gt.config.json"));
  const upstreamDir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-i18n-"));
  try {
    const tmpConfig = NodePath.join(tmp, "gt.config.json");
    writeJson(tmpConfig, {
      ...config,
      locales: [],
      files: { gt: { output: `${tmp}/[locale].json` } },
    });
    const gt = NodeChildProcess.spawnSync(command, [...args, "--config", tmpConfig], {
      cwd: appDir,
      encoding: "utf8",
    });
    if (gt.status !== 0) throw new Error(`${app}: gt generate failed\n${gt.stdout}${gt.stderr}`);
    return {
      app,
      appDir,
      defaultLocale: config.defaultLocale,
      locales: config.locales,
      upstreamDir,
      forkDir: NodePath.join(upstreamDir, "..", "fork-translations"),
      generated: readJson(NodePath.join(tmp, `${config.defaultLocale}.json`)),
    };
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
};

const readCatalog = (dir: string, locale: string): Catalog | undefined => {
  const file = NodePath.join(dir, `${locale}.json`);
  return NodeFS.existsSync(file) ? readJson(file) : undefined;
};

/** One locale's catalog for `fork`: kept, moved (`moves` is new key -> old key), or English. */
export const translateLocale = (
  existing: Catalog,
  fork: Catalog,
  moves: ReadonlyMap<string, string>,
) => {
  const reset: string[] = [];
  const catalog = Object.fromEntries(
    Object.entries(fork).map(([key, text]) => {
      if (Object.hasOwn(existing, key)) return [key, existing[key]];
      const from = moves.get(key);
      if (from === undefined || !Object.hasOwn(existing, from)) return [key, text];
      const carried = carryTranslation(existing[from], text);
      if (carried === undefined) reset.push(`${from} -> ${key} ${JSON.stringify(existing[from])}`);
      return [key, carried ?? text];
    }),
  );
  return { catalog, reset };
};

/** Keeps existing fork translations, re-keys them when only GT's hash changed, fills new keys
 * with English, and drops stale ones. */
const generate = (app: App) => {
  const upstream: Catalog = readCatalog(app.upstreamDir, app.defaultLocale) ?? {};
  const fork = Object.fromEntries(
    Object.entries(app.generated).filter(([key]) => !Object.hasOwn(upstream, key)),
  );
  const { moves, ambiguous } = rekeyFork(readCatalog(app.forkDir, app.defaultLocale) ?? {}, fork);
  const reset: string[] = [];
  NodeFS.mkdirSync(app.forkDir, { recursive: true });
  writeJson(NodePath.join(app.forkDir, `${app.defaultLocale}.json`), fork);
  for (const locale of app.locales) {
    const result = translateLocale(readCatalog(app.forkDir, locale) ?? {}, fork, moves);
    writeJson(NodePath.join(app.forkDir, `${locale}.json`), result.catalog);
    reset.push(...result.reset.map((line) => `${locale} ${line}`));
  }
  console.log(`${app.app}: ${Object.keys(fork).length} fork strings in ${app.forkDir}`);
  if (moves.size > 0) console.log(`${app.app}: re-keyed ${moves.size} strings whose hash changed`);
  if (ambiguous.length > 0) {
    console.warn(
      `${app.app}: not re-keyed, English shared by several keys:\n  ${ambiguous.join("\n  ")}`,
    );
  }
  if (reset.length > 0) {
    console.warn(
      `${app.app}: reset to English, not a simple {var} string:\n  ${reset.join("\n  ")}`,
    );
  }
};

const check = (app: App): string[] => {
  const problems: string[] = [];
  const upstream: Catalog = readCatalog(app.upstreamDir, app.defaultLocale) ?? {};
  const fork: Catalog = readCatalog(app.forkDir, app.defaultLocale) ?? {};
  for (const [key, text] of Object.entries(app.generated)) {
    const committed = Object.hasOwn(upstream, key) ? upstream[key] : fork[key];
    if (committed === undefined) {
      problems.push(`${app.app}: ${key} ${JSON.stringify(text)} is in no catalog`);
    } else if (!sameText(committed, text)) {
      problems.push(
        `${app.app}: catalog has ${key} ${JSON.stringify(committed)}, source says ${JSON.stringify(text)}`,
      );
    }
  }
  // Upstream keys the fork's source lacks are tolerated: only an upstream edit could drop them.
  for (const key of missingFrom(fork, app.generated)) {
    problems.push(`${app.app}: fork key ${key} ${JSON.stringify(fork[key])} is stale`);
  }
  for (const key of Object.keys(fork).filter((key) => Object.hasOwn(upstream, key))) {
    problems.push(`${app.app}: fork key ${key} is already in upstream's catalog`);
  }
  const layers = [
    { dir: app.upstreamDir, source: upstream },
    ...(NodeFS.existsSync(app.forkDir) ? [{ dir: app.forkDir, source: fork }] : []),
  ];
  for (const { dir, source } of layers) {
    const name = NodePath.relative(root, dir);
    for (const locale of app.locales) {
      const catalog = readCatalog(dir, locale);
      if (catalog === undefined) {
        problems.push(`${name}/${locale}.json is missing`);
        continue;
      }
      for (const key of missingFrom(source, catalog)) {
        problems.push(`${name}/${locale}.json is missing ${key} ${JSON.stringify(source[key])}`);
      }
      for (const key of missingFrom(catalog, source)) {
        problems.push(`${name}/${locale}.json has ${key}, which its en.json lacks`);
      }
    }
  }
  return problems;
};

const main = () => {
  const [command, app = NodePath.relative(root, process.cwd())] = process.argv.slice(2);
  if (command === "generate" && APPS.includes(app)) {
    generate(scanApp(app));
  } else if (command === "check") {
    const problems = APPS.flatMap((app) => check(scanApp(app)));
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      console.error(
        "\nRun `vp run i18n:generate` in the app, then translate any new keys in every fork-translations catalog.",
      );
      process.exitCode = 1;
    } else {
      console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
    }
  } else {
    console.error("Usage: fork-i18n.ts check | fork-i18n.ts generate [apps/<app>]");
    process.exitCode = 1;
  }
};

if (import.meta.main) main();
