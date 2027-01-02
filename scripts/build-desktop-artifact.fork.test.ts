import * as NodeModule from "node:module";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  createBuildConfig,
  packWindowsServerAsar,
  validateWindowsPackagedPayload,
  WINDOWS_SERVER_ASAR_RESOURCE,
  WindowsPackagedPayloadValidationError,
} from "./build-desktop-artifact.ts";

interface ResEditModule {
  readonly editWindowsResources: (opts: {
    readonly file: string;
    readonly versionStrings: Record<string, string>;
    readonly fileVersion: string;
    readonly productVersion: string;
  }) => Promise<void>;
}

interface ReseditPackage {
  readonly NtExecutable: {
    readonly createEmpty: () => { readonly generate: () => ArrayBuffer };
  };
}

interface FsPromisesModule {
  writeFile: (...args: ReadonlyArray<unknown>) => Promise<void>;
}

class ResEditWriteError extends Schema.TaggedError<
  ResEditWriteError,
  { readonly brand: unique symbol }
>()("ResEditWriteError", {
  cause: Schema.Defect(),
}) {}

function loadAppBuilderModules() {
  const desktopRequire = NodeModule.createRequire(
    new URL("../apps/desktop/package.json", import.meta.url),
  );
  const electronBuilderRequire = NodeModule.createRequire(
    desktopRequire.resolve("electron-builder/package.json"),
  );
  const appBuilderRequire = NodeModule.createRequire(
    electronBuilderRequire.resolve("app-builder-lib/package.json"),
  );
  const resEdit = appBuilderRequire("./out/util/resEdit.js") as ResEditModule;
  const resedit = appBuilderRequire("resedit") as ReseditPackage;
  // Require via appBuilderRequire so the spy mutates the exact CJS exports object resEdit.js reads.
  const fsPromises = appBuilderRequire("fs/promises") as FsPromisesModule;
  return { resEdit, resedit, fsPromises } as const;
}

const APP_EXECUTABLE_NAME = "T3 Code (Beta).exe";

it.layer(NodeServices.layer)("build-desktop-artifact (fork)", (it) => {
  it.effect("bakes in a feed of our own only when the build names one", () =>
    Effect.gen(function* () {
      const publish = (env: Record<string, string>) =>
        createBuildConfig(
          "win",
          "nsis",
          "1.2.3-dir.7+abc",
          false,
          false,
          undefined,
          undefined,
        ).pipe(
          Effect.map((config) => config.publish),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );

      const feed = { T3CODE_DESKTOP_UPDATE_FEED_URL: "https://updates.example/t3/feed" };
      assert.deepEqual(yield* publish({ ...feed, GITHUB_REPOSITORY: "example/repo" }), [
        {
          provider: "generic",
          url: "https://updates.example/t3/feed",
          channel: "latest",
          useMultipleRangeRequest: false,
        },
      ]);
      assert.isNull(yield* publish({}));
    }),
  );

  it.effect(
    "validateWindowsPackagedPayload excludes resources/server-compile-cache from file count",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-win-compile-cache-test-",
          });

          const sourceDir = path.join(tempDir, "server-source");
          const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
          const nativePath = path.join(sourceDir, "node_modules/native/addon.node");
          yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
          yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
          yield* fs.writeFileString(serverEntryPath, "console.log('server');\n");
          yield* fs.writeFileString(nativePath, "MZ native-binary");

          const generatedAsarPath = path.join(tempDir, WINDOWS_SERVER_ASAR_RESOURCE);
          yield* packWindowsServerAsar({ sourceDir, asarPath: generatedAsarPath, arch: "x64" });

          const stageDistDir = path.join(tempDir, "dist");
          const packagedAppDir = path.join(stageDistDir, "win-unpacked");
          const resourcesDir = path.join(packagedAppDir, "resources");
          const compileCacheDir = path.join(resourcesDir, "server-compile-cache");
          yield* fs.makeDirectory(path.join(resourcesDir, "resource-monitor"), { recursive: true });
          yield* fs.makeDirectory(compileCacheDir, { recursive: true });
          yield* fs.copyFile(
            generatedAsarPath,
            path.join(resourcesDir, WINDOWS_SERVER_ASAR_RESOURCE),
          );
          yield* fs.copy(
            `${generatedAsarPath}.unpacked`,
            path.join(resourcesDir, `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked`),
          );
          yield* fs.writeFileString(
            path.join(resourcesDir, "resource-monitor/t3-resource-monitor.exe"),
            "monitor",
          );
          yield* fs.writeFileString(path.join(packagedAppDir, APP_EXECUTABLE_NAME), "electron");

          yield* fs.writeFileString(path.join(compileCacheDir, "manifest.json"), "{}\n");
          for (let index = 0; index < 29; index++) {
            yield* fs.writeFileString(path.join(compileCacheDir, `chunk-${index}.jsc`), "cache");
          }

          const result = yield* validateWindowsPackagedPayload({
            stageDistDir,
            appExecutableName: APP_EXECUTABLE_NAME,
            targetArch: "x64",
            fileLimit: 10,
          });
          assert.isAtMost(result.fileCount, 10);

          for (let index = 0; index < 12; index++) {
            yield* fs.writeFileString(path.join(packagedAppDir, `extra-${index}.dll`), "dll");
          }

          const error = yield* validateWindowsPackagedPayload({
            stageDistDir,
            appExecutableName: APP_EXECUTABLE_NAME,
            targetArch: "x64",
            fileLimit: 10,
          }).pipe(Effect.flip);

          assert.instanceOf(error, WindowsPackagedPayloadValidationError);
          assert.equal(error.reason, "file-limit-exceeded");
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("app-builder-lib resEdit retries transient EBUSY write errors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resedit-retry-" });
        const exePath = path.join(tempDir, "app.exe");
        const { resEdit, resedit, fsPromises } = loadAppBuilderModules();

        yield* fs.writeFile(exePath, Buffer.from(resedit.NtExecutable.createEmpty().generate()));

        const originalWriteFile = fsPromises.writeFile;
        let writeCalls = 0;
        fsPromises.writeFile = async (...args) => {
          writeCalls += 1;
          if (writeCalls <= 2) {
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return originalWriteFile(...args);
        };

        try {
          yield* Effect.promise(() =>
            resEdit.editWindowsResources({
              file: exePath,
              versionStrings: { FileDescription: "T3 Code" },
              fileVersion: "0.1.13",
              productVersion: "0.1.13",
            }),
          );
        } finally {
          fsPromises.writeFile = originalWriteFile;
        }

        assert.equal(writeCalls, 3);
      }),
    ),
  );

  it.effect("app-builder-lib resEdit fails fast on non-transient write errors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resedit-failfast-" });
        const exePath = path.join(tempDir, "app.exe");
        const { resEdit, resedit, fsPromises } = loadAppBuilderModules();

        yield* fs.writeFile(exePath, Buffer.from(resedit.NtExecutable.createEmpty().generate()));

        const originalWriteFile = fsPromises.writeFile;
        let writeCalls = 0;
        fsPromises.writeFile = async () => {
          writeCalls += 1;
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        };

        const error = yield* Effect.tryPromise({
          try: async () => {
            try {
              await resEdit.editWindowsResources({
                file: exePath,
                versionStrings: { FileDescription: "T3 Code" },
                fileVersion: "0.1.13",
                productVersion: "0.1.13",
              });
            } finally {
              fsPromises.writeFile = originalWriteFile;
            }
          },
          catch: (cause) => new ResEditWriteError({ cause }),
        }).pipe(Effect.flip);

        assert.equal(writeCalls, 1);
        assert.instanceOf(error, ResEditWriteError);
        assert.instanceOf(error.cause, Error);
        assert.equal((error.cause as { code?: string }).code, "ENOENT");
      }),
    ),
  );
});
