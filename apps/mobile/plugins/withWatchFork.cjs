const { withXcodeProject } = require("expo/config-plugins");
const fs = require("node:fs");
const path = require("node:path");

const name = "QuestionsWatch";

function writeWatchResources(directory, icon) {
  const keys = require("../watchFork/strings.json");
  const root = path.join(__dirname, "../src/i18n");
  const locales = fs
    .readdirSync(path.join(root, "fork-translations"))
    .filter((file) => file.endsWith(".json"));
  const lines = locales.map((file) => {
    const strings = {
      ...require(path.join(root, "translations", file)),
      ...require(path.join(root, "fork-translations", file)),
    };
    const values = Object.entries(keys).map(([field, key]) => {
      if (typeof strings[key] !== "string")
        throw new Error("Missing watch string " + field + " in " + file);
      return field + ": " + JSON.stringify(strings[key]);
    });
    return 'case "' + file.split(/[.-]/)[0] + '": return WatchCopy(' + values.join(", ") + ")";
  });
  fs.writeFileSync(
    path.join(directory, "WatchCopy.swift"),
    [
      "import Foundation",
      "struct WatchCopy {",
      ...Object.keys(keys).map((field) => "let " + field + ": String"),
      "static func localized(_ language: String) -> WatchCopy { switch language {",
      ...lines,
      'default: return localized("en")',
      "} } }",
    ].join("\n"),
  );
  const icons = path.join(directory, "Assets.xcassets/AppIcon.appiconset");
  fs.mkdirSync(icons, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, "..", icon), path.join(icons, "Icon.png"));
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

module.exports = (config) => {
  const ios = (((((config.extra ??= {}).eas ??= {}).build ??= {}).experimental ??= {}).ios ??= {});
  const targets = (ios.appExtensions ??= []);
  if (!targets.some((target) => target.targetName === name))
    targets.push({
      targetName: name,
      bundleIdentifier: config.ios.bundleIdentifier + ".watchkitapp",
    });
  return withXcodeProject(config, (config) => {
    const project = config.modResults;

    const bundle = config.ios.bundleIdentifier;
    const dir = path.join(config.modRequest.platformProjectRoot, name);
    fs.cpSync(path.join(__dirname, "../watchFork"), dir, { recursive: true });
    writeWatchResources(dir, config.icon);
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
};
