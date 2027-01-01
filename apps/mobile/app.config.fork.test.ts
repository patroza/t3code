// oxlint-disable t3code/no-mock-soup-in-tests -- isolates the fork config from the public config loader's environment reads
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

const forkIdentity = {
  T3CODE_MOBILE_IOS_BUNDLE_IDENTIFIER: "dev.example.t3code",
  T3CODE_MOBILE_IOS_TEAM_ID: "TEAM123456",
  T3CODE_MOBILE_EXPO_OWNER: "example",
  T3CODE_MOBILE_EAS_PROJECT_ID: "00000000-0000-4000-8000-000000000000",
};

async function loadConfig(variant: string, env: Record<string, string>) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("./app.config.ts")).default;
}

it("leaves upstream's config alone without a fork identity", async () => {
  const config = await loadConfig("production", {});
  expect(config.ios?.bundleIdentifier).toBe("com.t3tools.t3code");
  expect(config.owner).not.toBe("example");
});

it.each(["development", "production"])(
  "moves every iOS identifier to the fork bundle for %s but keeps the Android package",
  async (variant) => {
    const upstream = await loadConfig(variant, {});
    const config = await loadConfig(variant, forkIdentity);
    const iosSurface = JSON.stringify({ ios: config.ios, plugins: config.plugins });
    expect(iosSurface).not.toMatch(/com\.t3tools\.t3code(?![\w-])/);
    expect(config.ios?.bundleIdentifier).toBe(
      upstream.ios?.bundleIdentifier?.replace("com.t3tools.t3code", "dev.example.t3code"),
    );
    expect(iosSurface).toContain(`group.${config.ios?.bundleIdentifier}`);
    expect(config.android?.package).toBe(upstream.android?.package);
    expect(config.ios?.appleTeamId).toBe("TEAM123456");
    expect(config.owner).toBe("example");
    // A handled notification goes off the phone while the app is not on screen.
    expect(config.ios?.infoPlist?.UIBackgroundModes).toEqual([
      ...(upstream.ios?.infoPlist?.UIBackgroundModes ?? []),
      "remote-notification",
    ]);
    expect(config.extra?.eas?.projectId).toBe(forkIdentity.T3CODE_MOBILE_EAS_PROJECT_ID);
    expect(config.updates?.url).toBe(
      `https://u.expo.dev/${forkIdentity.T3CODE_MOBILE_EAS_PROJECT_ID}`,
    );
  },
);

it("disables OTA for a fork owner without its own EAS project", async () => {
  const config = await loadConfig("production", { T3CODE_MOBILE_EXPO_OWNER: "example" });
  expect(config.updates).toEqual({ enabled: false });
  expect(config.extra?.eas).toBeUndefined();
});

it("pins an explicit runtime version", async () => {
  const config = await loadConfig("production", { MOBILE_RUNTIME_VERSION_OVERRIDE: "abc123" });
  expect(config.runtimeVersion).toBe("abc123");
});

vi.mock("gt-react-native", () => ({ msg: (text: string) => text }));

it("builds the watch copy from the same messages as the phone catalogs", async () => {
  const { watchStrings } = await import("./src/features/lead-threads/watchStringsFork");
  const { default: keys } = await import("./modules/t3-lead-push/ios/watchFork/strings.json");
  const { default: upstream } = await import("./src/i18n/translations/en.json");
  const { default: fork } = await import("./src/i18n/fork-translations/en.json");
  const catalog = { ...upstream, ...fork };
  expect(
    Object.fromEntries(
      Object.entries(keys).map(([field, key]) => [field, Reflect.get(catalog, key)]),
    ),
  ).toEqual(watchStrings);
});

it("strips the watch icon alpha channel and rejects RGBA or wrong-size icons", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { assertOpaqueWatchIcon, generateWatchIcon } = await import("./plugins/withWatchFork.cjs");
  const sourcePath = path.resolve(import.meta.dirname, "../../assets/prod/black-ios-1024.png");
  const sourcePng = fs.readFileSync(sourcePath);

  expect(() => assertOpaqueWatchIcon(sourcePng, sourcePath)).toThrow(/colorType 6/);

  const flattened = await generateWatchIcon({
    projectRoot: import.meta.dirname,
    iconPath: "../../assets/prod/black-ios-1024.png",
    backgroundColor: "#000000",
  });
  expect(() => assertOpaqueWatchIcon(flattened, "generated")).not.toThrow();

  const wrongSize = Buffer.from(flattened);
  wrongSize.writeUInt32BE(512, 16);
  expect(() => assertOpaqueWatchIcon(wrongSize, "wrong-size")).toThrow(/1024x1024/);
});

function stripSwiftComments(source: string): string {
  let out = "";
  let inString = false;
  let blockDepth = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        i += 1;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        i += 1;
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      if (i < source.length) out += "\n";
    } else if (ch === "/" && next === "*") {
      blockDepth = 1;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function extractSwiftStruct(source: string, structName: string): string {
  const start = source.search(new RegExp(`\\bstruct\\s+${structName}\\b`));
  if (start === -1) return "";
  const openBrace = source.indexOf("{", start);
  if (openBrace === -1) return "";
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return "";
}

function assertWatchViewUnclipped(rawSwift: string) {
  const swift = stripSwiftComments(rawSwift);
  // Forbid any text truncation, slicing, or clipping anywhere in the watch app code.
  expect(swift).not.toMatch(/\.lineLimit\(\s*(?!nil\b)[^)]+\)/);
  expect(swift).not.toMatch(/\.truncationMode\(/);
  expect(swift).not.toMatch(/\.clipped\(/);
  expect(swift).not.toMatch(/\.frame\([^)]*\b(?:maxHeight|height)\s*:/);
  expect(swift).not.toMatch(/\.(?:prefix|suffix|dropFirst|dropLast)\(/);
  expect(swift).not.toContain("…");
  expect(swift).not.toMatch(/"[^"]*\.\.\.[^"]*"/);

  const questionView = extractSwiftStruct(swift, "QuestionView");
  const blocksView = extractSwiftStruct(swift, "BlocksView");
  const contextView = extractSwiftStruct(swift, "ContextMessagesView");

  expect(questionView).toContain("ScrollView");
  expect(questionView).toContain("BlocksView(");
  expect(questionView).toContain("question.blocks");
  expect(questionView).toMatch(/ForEach\(\s*question\.options\.indices\s*,\s*id:\s*\\\.self\s*\)/);
  // "Messages before this" sits directly below the question body and above the first option, once.
  const blocksPos = questionView.indexOf("question.blocks");
  const contextMatches = [...questionView.matchAll(/if\s+card\.hasContext\b/g)];
  const optionsPos = questionView.indexOf("ForEach(question.options.indices");
  expect(contextMatches).toHaveLength(1);
  expect(contextMatches[0]!.index!).toBeGreaterThan(blocksPos);
  expect(contextMatches[0]!.index!).toBeLessThan(optionsPos);
  // Option label itself must wrap without limit.
  const optionLabelChain =
    questionView.match(
      /Text\(verbatim:\s*option\.label\)[\s\S]*?(?=\n\s*(?:if\b|BlocksView\(|Text\(|Label\(|\}))/,
    )?.[0] ?? "";
  expect(optionLabelChain).toContain(".lineLimit(nil)");
  expect(optionLabelChain).toContain(".fixedSize(horizontal: false, vertical: true)");
  // Option description must actually be rendered in QuestionView (not only named in a comment).
  expect(questionView).toMatch(
    /if\s+let\s+\w+\s*=\s*option\.description[\s\S]*?BlocksView\([\s\S]*?option\.descriptionBlocks/,
  );

  // Both code and prose branches in BlocksView must wrap without limit.
  const codeBlockChain =
    blocksView.match(
      /if\s+block\.kind\s*==\s*"code"[\s\S]*?Text\(verbatim:\s*block\.text\)[\s\S]*?(?=\n\s*\}\s*\n\s*\.padding)/,
    )?.[0] ?? "";
  expect(codeBlockChain).toContain(".lineLimit(nil)");
  expect(codeBlockChain).toContain(".fixedSize(horizontal: false, vertical: true)");
  const proseBlockChain =
    blocksView.match(/\}\s*else\s*\{\s*Text\(verbatim:\s*block\.text\)[\s\S]*?(?=\n\s*\})/)?.[0] ??
    "";
  expect(proseBlockChain).toContain(".lineLimit(nil)");
  expect(proseBlockChain).toContain(".fixedSize(horizontal: false, vertical: true)");

  expect(contextView).toContain("ScrollView");
  expect(contextView).toContain("BlocksView(");
}

it("keeps the watch app view free of text truncation and renders full option descriptions", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const swiftPath = path.resolve(
    import.meta.dirname,
    "modules/t3-lead-push/ios/watchFork/QuestionsApp.swift",
  );
  const swift = fs.readFileSync(swiftPath, "utf8");
  assertWatchViewUnclipped(swift);

  // Prove every clipping or dropping regression is refused by this check.
  expect(() =>
    assertWatchViewUnclipped(
      swift.replace(".padding(.bottom, 4)", ".frame(maxHeight: 24).clipped()"),
    ),
  ).toThrow();
  expect(() =>
    assertWatchViewUnclipped(
      swift.replace(
        "Text(verbatim: option.label)",
        'Text(verbatim: String(option.label.prefix(20)) + "…")',
      ),
    ),
  ).toThrow();
  expect(() =>
    assertWatchViewUnclipped(
      swift.replace(
        "Text(verbatim: option.label)",
        'Text(verbatim: String(option.label.dropLast(10)) + "...")',
      ),
    ),
  ).toThrow();
  expect(() =>
    assertWatchViewUnclipped(
      swift.replace(
        "ForEach(question.options.indices, id: \\.self)",
        "ForEach(Array(question.options.indices).dropLast(), id: \\.self)",
      ),
    ),
  ).toThrow();
  expect(() =>
    assertWatchViewUnclipped(
      swift.replace(
        /if let detail = option\.description[\s\S]*?copy: copy\n\s*\)\n\s*\}/,
        "// option.description removed",
      ),
    ),
  ).toThrow();
  expect(() => {
    const qStart = swift.indexOf("struct QuestionView");
    const broken = swift.slice(0, qStart) + swift.slice(qStart).replace("ScrollView {", "VStack {");
    assertWatchViewUnclipped(broken);
  }).toThrow();
  expect(() => {
    const labelStart = swift.indexOf("Text(verbatim: option.label)");
    const broken =
      swift.slice(0, labelStart) + swift.slice(labelStart).replace(".lineLimit(nil)", "");
    assertWatchViewUnclipped(broken);
  }).toThrow();
  expect(() => {
    const labelStart = swift.indexOf("Text(verbatim: option.label)");
    const broken =
      swift.slice(0, labelStart) +
      swift.slice(labelStart).replace(".fixedSize(horizontal: false, vertical: true)", "");
    assertWatchViewUnclipped(broken);
  }).toThrow();
  expect(() => {
    const elseStart = swift.indexOf("} else {\n          Text(verbatim: block.text)");
    const broken =
      swift.slice(0, elseStart) + swift.slice(elseStart).replace(".lineLimit(nil)", "");
    assertWatchViewUnclipped(broken);
  }).toThrow();
  expect(() => {
    const elseStart = swift.indexOf("} else {\n          Text(verbatim: block.text)");
    const broken =
      swift.slice(0, elseStart) +
      swift.slice(elseStart).replace(".fixedSize(horizontal: false, vertical: true)", "");
    assertWatchViewUnclipped(broken);
  }).toThrow();
});
