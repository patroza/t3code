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

it("keeps the watch app view free of text truncation and renders full option descriptions", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const swiftPath = path.resolve(
    import.meta.dirname,
    "modules/t3-lead-push/ios/watchFork/QuestionsApp.swift",
  );
  const swift = fs.readFileSync(swiftPath, "utf8");

  // Refuses finite line limits, truncation modes, or fixed heights that clip card text.
  expect(swift).not.toMatch(/\.lineLimit\(\s*(?!nil\b)[^)]+\)/);
  expect(swift).not.toMatch(/\.truncationMode\(/);
  expect(swift).not.toMatch(/\.frame\([^)]*\bheight\s*:/);
  // Allows full scrolling and renders option descriptions in full.
  expect(swift).toContain("ScrollView");
  expect(swift).toContain(".lineLimit(nil)");
  expect(swift).toContain(".fixedSize(horizontal: false, vertical: true)");
  expect(swift).toContain("option.description");
});
