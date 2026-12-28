const { withXcodeProject } = require("expo/config-plugins");
const fs = require("node:fs");
const path = require("node:path");

module.exports = (config) =>
  withXcodeProject(config, (config) => {
    const project = config.modResults;
    const name = "QuestionsWatch";
    const bundle = config.ios.bundleIdentifier;
    const dir = path.join(config.modRequest.platformProjectRoot, name);
    fs.cpSync(path.join(__dirname, "../watchFork"), dir, { recursive: true });
    project.hash.project.objects.PBXTargetDependency ??= {};
    project.hash.project.objects.PBXContainerItemProxy ??= {};
    const target = project.addTarget(name, "watch2_app", name, bundle + ".watchkitapp");
    target.pbxNativeTarget.productType = '"com.apple.product-type.application"';
    const objects = project.hash.project.objects;
    const list = objects.XCConfigurationList[target.pbxNativeTarget.buildConfigurationList];
    for (const { value } of list.buildConfigurations) {
      const settings = objects.XCBuildConfiguration[value].buildSettings;
      delete settings.INFOPLIST_FILE;
      Object.assign(settings, {
        SDKROOT: "watchos",
        SUPPORTED_PLATFORMS: '"watchos watchsimulator"',
        TARGETED_DEVICE_FAMILY: 4,
        WATCHOS_DEPLOYMENT_TARGET: "10.0",
        SWIFT_VERSION: "5.0",
        GENERATE_INFOPLIST_FILE: "YES",
        INFOPLIST_KEY_WKCompanionAppBundleIdentifier: bundle,
        INFOPLIST_KEY_WKApplication: "YES",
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
    return config;
  });
