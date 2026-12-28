const { withDangerousMod, withXcodeProject } = require("expo/config-plugins");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");

const name = "QuestionsWatch";
const WATCH_ICON_SIZE = 1024;
const PNG_COLOR_TYPE_RGB = 2;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Lives under the Apple-only Expo module so Swift/plist edits only change the iOS fingerprint.
const watchSourceDir = path.join(__dirname, "../modules/t3-lead-push/ios/watchFork");

function loadImageUtils() {
  try {
    return require("@expo/image-utils");
  } catch {
    const fromExpo = createRequire(require.resolve("expo/package.json"));
    const fromCli = createRequire(fromExpo.resolve("@expo/cli/package.json"));
    return fromCli("@expo/image-utils");
  }
}

function assertOpaqueWatchIcon(buffer, label = "watch icon") {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < 33 ||
    !buffer.subarray(0, 8).equals(PNG_SIGNATURE)
  ) {
    throw new Error(`Invalid watch app icon (${label}): expected a PNG file.`);
  }
  const ihdrLength = buffer.readUInt32BE(8);
  const ihdrType = buffer.toString("ascii", 12, 16);
  if (ihdrLength !== 13 || ihdrType !== "IHDR") {
    throw new Error(`Invalid watch app icon (${label}): missing PNG IHDR chunk.`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const colorType = buffer[25];
  if (width !== WATCH_ICON_SIZE || height !== WATCH_ICON_SIZE) {
    throw new Error(
      `Invalid watch app icon (${label}): expected ${WATCH_ICON_SIZE}x${WATCH_ICON_SIZE}, got ${width}x${height}.`,
    );
  }
  if (colorType !== PNG_COLOR_TYPE_RGB) {
    throw new Error(
      `Invalid watch app icon (${label}): expected RGB PNG without alpha (colorType 2), got colorType ${colorType}.`,
    );
  }
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    if (type === "tRNS") {
      throw new Error(`Invalid watch app icon (${label}): PNG contains a tRNS transparency chunk.`);
    }
    if (type === "IEND") break;
    offset += 12 + length;
  }
}

async function generateWatchIcon({ projectRoot, iconPath, backgroundColor = "#000000" }) {
  const { generateImageAsync } = loadImageUtils();
  const resolvedSrc = path.resolve(projectRoot, iconPath);
  const options = {
    src: resolvedSrc,
    name: "Icon.png",
    width: WATCH_ICON_SIZE,
    height: WATCH_ICON_SIZE,
    resizeMode: "cover",
    removeTransparency: true,
    backgroundColor,
  };
  let { source } = await generateImageAsync({ projectRoot }, options);
  // @expo/image-utils' sharp branch composites onto backgroundColor without dropping the alpha
  // channel; a second pass without backgroundColor hits sharp.flatten() and emits RGB.
  if (source.length >= 26 && source[25] !== PNG_COLOR_TYPE_RGB) {
    const tmpPath = path.join(os.tmpdir(), `t3-watch-icon-${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(tmpPath, source);
    try {
      ({ source } = await generateImageAsync(
        { projectRoot },
        { ...options, src: tmpPath, backgroundColor: undefined },
      ));
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  }
  assertOpaqueWatchIcon(source, resolvedSrc);
  return source;
}

function renderWatchCopy() {
  const keys = JSON.parse(fs.readFileSync(path.join(watchSourceDir, "strings.json"), "utf8"));
  const root = path.join(__dirname, "../src/i18n");
  const locales = fs
    .readdirSync(path.join(root, "fork-translations"))
    .filter((file) => file.endsWith(".json"))
    .sort();
  const lines = locales.map((file) => {
    const strings = {
      ...JSON.parse(fs.readFileSync(path.join(root, "translations", file), "utf8")),
      ...JSON.parse(fs.readFileSync(path.join(root, "fork-translations", file), "utf8")),
    };
    const values = Object.entries(keys).map(([field, key]) => {
      if (typeof strings[key] !== "string")
        throw new Error("Missing watch string " + field + " in " + file);
      return field + ": " + JSON.stringify(strings[key]);
    });
    return 'case "' + file.split(/[.-]/)[0] + '": return WatchCopy(' + values.join(", ") + ")";
  });
  return [
    "import Foundation",
    "struct WatchCopy {",
    ...Object.keys(keys).map((field) => "let " + field + ": String"),
    "static func localized(_ language: String) -> WatchCopy { switch language {",
    ...lines,
    'default: return localized("en")',
    "} } }",
  ].join("\n");
}

async function writeWatchIconCatalog(directory, { projectRoot, iconPath, backgroundColor }) {
  if (!iconPath) {
    throw new Error("Invalid watch app icon: config.icon is not set.");
  }
  const catalog = path.join(directory, "Assets.xcassets");
  const icons = path.join(catalog, "AppIcon.appiconset");
  const iconBuffer = await generateWatchIcon({ projectRoot, iconPath, backgroundColor });
  fs.mkdirSync(icons, { recursive: true });
  fs.writeFileSync(
    path.join(catalog, "Contents.json"),
    JSON.stringify({ info: { author: "xcode", version: 1 } }),
  );
  fs.writeFileSync(path.join(icons, "Icon.png"), iconBuffer);
  fs.writeFileSync(
    path.join(icons, "Contents.json"),
    JSON.stringify({
      images: [
        { filename: "Icon.png", idiom: "universal", platform: "watchos", size: "1024x1024" },
      ],
      info: { author: "xcode", version: 1 },
    }),
  );
}

/** Hashes only the resolved watch translations; watch Swift/plist live under modules/t3-lead-push/ios. */
function watchFingerprintSources() {
  return [
    { type: "contents", id: "watchCopy", contents: renderWatchCopy(), reasons: ["watchCompanion"] },
  ];
}

function withWatchIcon(config) {
  return withDangerousMod(config, [
    "ios",
    async (modConfig) => {
      const dir = path.join(modConfig.modRequest.platformProjectRoot, name);
      await writeWatchIconCatalog(dir, {
        projectRoot: modConfig.modRequest.projectRoot,
        iconPath: modConfig.icon,
        backgroundColor: modConfig.android?.adaptiveIcon?.backgroundColor ?? "#000000",
      });
      return modConfig;
    },
  ]);
}

function withWatchFork(config) {
  const ios = (((((config.extra ??= {}).eas ??= {}).build ??= {}).experimental ??= {}).ios ??= {});
  const targets = (ios.appExtensions ??= []);
  if (!targets.some((target) => target.targetName === name))
    targets.push({
      targetName: name,
      bundleIdentifier: config.ios.bundleIdentifier + ".watchkitapp",
    });
  return withXcodeProject(withWatchIcon(config), (config) => {
    const project = config.modResults;

    const bundle = config.ios.bundleIdentifier;
    const dir = path.join(config.modRequest.platformProjectRoot, name);
    fs.cpSync(watchSourceDir, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "WatchCopy.swift"), renderWatchCopy());
    if (
      Object.values(project.pbxNativeTargetSection()).some(
        (target) => target.name === '"QuestionsWatch"' || target.name === name,
      )
    )
      return config;
    project.hash.project.objects.PBXTargetDependency ??= {};
    project.hash.project.objects.PBXContainerItemProxy ??= {};
    const target = project.addTarget(name, "watch2_app", name, bundle + ".watchkitapp");
    target.pbxNativeTarget.productType = '"com.apple.product-type.application"';
    const objects = project.hash.project.objects;
    const list = objects.XCConfigurationList[target.pbxNativeTarget.buildConfigurationList];
    for (const { value } of list.buildConfigurations) {
      const settings = objects.XCBuildConfiguration[value].buildSettings;
      // EAS writes the remote build number into each target’s plist.
      settings.INFOPLIST_FILE = name + "/Info.plist";
      Object.assign(settings, {
        ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon",
        SDKROOT: "watchos",
        SUPPORTED_PLATFORMS: '"watchos watchsimulator"',
        TARGETED_DEVICE_FAMILY: 4,
        WATCHOS_DEPLOYMENT_TARGET: "10.0",
        SWIFT_VERSION: "5.0",
        GENERATE_INFOPLIST_FILE: "YES",
        INFOPLIST_KEY_WKCompanionAppBundleIdentifier: bundle,
        INFOPLIST_KEY_WKApplication: "YES",
        SKIP_INSTALL: "YES",
        ...(config.ios.appleTeamId ? { DEVELOPMENT_TEAM: config.ios.appleTeamId } : {}),
        CURRENT_PROJECT_VERSION: config.ios.buildNumber ?? "1",
        MARKETING_VERSION: config.version,
      });
    }
    project.addBuildPhase(
      fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".swift"))
        .map((f) => name + "/" + f),
      "PBXSourcesBuildPhase",
      "Sources",
      target.uuid,
    );
    project.addBuildPhase(
      [name + "/Assets.xcassets"],
      "PBXResourcesBuildPhase",
      "Resources",
      target.uuid,
    );
    return config;
  });
}

withWatchFork.assertOpaqueWatchIcon = assertOpaqueWatchIcon;
withWatchFork.generateWatchIcon = generateWatchIcon;
withWatchFork.watchFingerprintSources = watchFingerprintSources;
module.exports = withWatchFork;
