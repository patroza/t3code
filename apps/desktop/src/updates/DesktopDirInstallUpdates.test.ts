// oxlint-disable t3code/no-mock-soup-in-tests -- ElectronApp needs a running Electron and the dir-install updater under test never calls it
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as DesktopLifecycle from "../app/DesktopLifecycle.ts";
import * as DesktopNetworkCost from "../app/DesktopNetworkCost.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as DesktopAlwaysOn from "../backend/DesktopAlwaysOn.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopDirInstallUpdates from "./DesktopDirInstallUpdates.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

// Directory deploys ship no app-update.yml, so nothing stands in for a feed.
const noFeed = { T3CODE_DESKTOP_MOCK_UPDATES: "false" };

const fileSystem = (files: ReadonlySet<string> = new Set()) =>
  FileSystem.layerNoop({
    exists: (path) => Effect.succeed(files.has(path)),
    readFileString: (path) =>
      Effect.fail(
        PlatformError.systemError({
          module: "FileSystem",
          method: "readFileString",
          _tag: "NotFound",
          pathOrDescriptor: path,
        }),
      ),
    makeDirectory: () => Effect.void,
    writeFileString: () => Effect.void,
    rename: () => Effect.void,
    remove: () => Effect.void,
  });

const dirInstall = () => {
  const installDirectory = { build: "build-a", relaunches: 0 };
  const layer = Layer.effect(DesktopUpdates.DesktopUpdates, DesktopUpdates.make).pipe(
    Layer.provide(
      DesktopDirInstallUpdates.layerTest({
        readInstalledBuild: Effect.sync(() => installDirectory.build),
        version: "1.2.3",
        relaunch: Effect.sync(() => {
          installDirectory.relaunches += 1;
        }),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        fileSystem(),
        DesktopUpdatePolicy.layerTest(),
        Layer.succeed(DesktopAlwaysOn.DesktopAlwaysOn, {
          isAlwaysOn: () => Effect.succeed(true),
        }),
        Layer.succeed(DesktopNetworkCost.DesktopNetworkCost, {
          isMetered: () => Effect.succeed(false),
        }),
      ),
    ),
    Layer.provide(makeHarness({ platform: "linux", env: noFeed }).layer),
  );
  return { installDirectory, layer };
};

const untilDownloaded = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const { changes } = yield* updates.subscribe;
  return yield* changes.pipe(
    Stream.filter((state) => state.status === "downloaded"),
    Stream.runHead,
    Effect.forkChild,
  );
});

describe("DesktopDirInstallUpdates", () => {
  it.effect("offers a build swapped into the install directory and relaunches into it", () => {
    const { installDirectory, layer } = dirInstall();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.notEqual((yield* updates.getState).status, "disabled");

        const unchanged = yield* updates.check("menu");
        assert.isTrue(unchanged.checked);
        assert.equal(unchanged.state.status, "up-to-date");

        installDirectory.build = "build-b";
        const downloaded = yield* untilDownloaded;
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(downloaded);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.3");

        const install = yield* updates.install;
        assert.isTrue(install.accepted);
        assert.equal(installDirectory.relaunches, 1);
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect("finds a swapped build on an explicit check", () => {
    const { installDirectory, layer } = dirInstall();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        installDirectory.build = "build-b";
        const downloaded = yield* untilDownloaded;
        yield* updates.check("menu");
        yield* Fiber.join(downloaded);
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect("takes over only packaged directory installs", () =>
    Effect.gen(function* () {
      const takesOver = (input: {
        readonly platform: NodeJS.Platform;
        readonly executable: string;
        readonly files?: ReadonlyArray<string>;
        readonly env?: Record<string, string>;
        readonly policy?: DesktopUpdatePolicy.UpdatePolicy;
      }) =>
        DesktopDirInstallUpdates.enableDirInstall.pipe(
          Effect.flatMap((enable) => enable(Effect.succeedSome("disabled upstream"))),
          Effect.map(Option.isNone),
          Effect.provide(
            DesktopDirInstallUpdates.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  fileSystem(new Set(input.files)),
                  DesktopUpdatePolicy.layerTest(input.policy),
                  Layer.mock(ElectronApp.ElectronApp, {}),
                  Layer.mock(ElectronWindow.ElectronWindow, {}),
                  Layer.mock(DesktopWindow.DesktopWindow, {}),
                  DesktopShutdown.layer,
                  Layer.succeed(HostProcess.ExecutablePath, input.executable),
                ),
              ),
              Layer.provide(
                makeHarness({ platform: input.platform, env: { ...noFeed, ...input.env } }).layer,
              ),
            ),
          ),
          Effect.scoped,
        );
      const linuxDir = { platform: "linux", executable: "/opt/t3code/t3code" } as const;
      const windows = { platform: "win32", executable: "/T3 Code/T3 Code.exe" } as const;

      assert.isTrue(yield* takesOver(linuxDir));
      assert.isFalse(yield* takesOver({ ...linuxDir, files: ["/missing/resources/package-type"] }));
      assert.isFalse(yield* takesOver({ ...linuxDir, env: { APPIMAGE: "/opt/T3.AppImage" } }));
      assert.isFalse(
        yield* takesOver({ ...linuxDir, env: { T3CODE_DISABLE_AUTO_UPDATE: "true" } }),
      );
      assert.isFalse(
        yield* takesOver({
          ...linuxDir,
          policy: { ...DesktopUpdatePolicy.unmanagedUpdatePolicy, mode: "off" },
        }),
      );

      assert.isFalse(yield* takesOver(windows));
      assert.isTrue(
        yield* takesOver({
          ...windows,
          files: [`/T3 Code/${DesktopDirInstallUpdates.DIR_DEPLOY_MARKER_FILE}`],
        }),
      );
      assert.isFalse(
        yield* takesOver({
          ...windows,
          files: [
            `/T3 Code/${DesktopDirInstallUpdates.DIR_DEPLOY_MARKER_FILE}`,
            "/missing/resources/app-update.yml",
          ],
        }),
      );

      assert.isFalse(
        yield* takesOver({ platform: "darwin", executable: "/Applications/T3 Code.app/t3code" }),
      );
    }),
  );

  it.effect(
    "shuts down and exits directly on Linux even while DesktopLifecycle guards before-quit",
    () =>
      Effect.gen(function* () {
        const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
        const events: Array<string> = [];
        let deploySha = "sha-a";
        let relaunchOptions: Electron.RelaunchOptions | undefined;

        const fsLayer = FileSystem.layerNoop({
          exists: () => Effect.succeed(false),
          readFileString: (path) =>
            path.endsWith(DesktopDirInstallUpdates.DIR_DEPLOY_MARKER_FILE)
              ? Effect.succeed(deploySha)
              : Effect.fail(
                  PlatformError.systemError({
                    module: "FileSystem",
                    method: "readFileString",
                    _tag: "NotFound",
                    pathOrDescriptor: path,
                  }),
                ),
          stat: () =>
            Effect.fail(
              PlatformError.systemError({
                module: "FileSystem",
                method: "stat",
                _tag: "NotFound",
                pathOrDescriptor: "/opt/t3code/t3code",
              }),
            ),
          makeDirectory: () => Effect.void,
          writeFileString: () => Effect.void,
          rename: () => Effect.void,
          remove: () => Effect.void,
        });

        const electronAppLayer = Layer.mock(ElectronApp.ElectronApp, {
          quit: Effect.sync(() => {
            events.push("app.quit");
            let prevented = false;
            appListeners.get("before-quit")?.({
              preventDefault: () => {
                prevented = true;
              },
            });
            if (!prevented) events.push("app.quit-allowed");
          }),
          exit: (code) =>
            Effect.sync(() => {
              events.push(`app.exit(${code})`);
            }),
          relaunch: (options) =>
            Effect.sync(() => {
              relaunchOptions = options;
              events.push("app.relaunch");
            }),
          onBeforeQuitForUpdate: (listener) =>
            Effect.sync(() => {
              appListeners.set("before-quit-for-update", listener);
            }),
          on: (eventName, listener) =>
            Effect.sync(() => {
              appListeners.set(
                eventName,
                listener as unknown as (...args: readonly unknown[]) => void,
              );
            }),
        });

        const electronWindowLayer = Layer.mock(ElectronWindow.ElectronWindow, {
          sendAll: () => Effect.void,
          destroyAll: Effect.sync(() => {
            events.push("window.destroyAll");
          }),
        });

        const desktopWindowLayer = Layer.mock(DesktopWindow.DesktopWindow, {
          flushMainWindowBounds: Effect.sync(() => {
            events.push("window.flushBounds");
          }),
        });

        const electronThemeLayer = Layer.mock(ElectronTheme.ElectronTheme, {
          onUpdated: () => Effect.void,
        });

        const shutdownRequested = yield* Deferred.make<void>();
        const shutdownCompleted = yield* Deferred.make<void>();
        const shutdownLayer = Layer.succeed(DesktopShutdown.DesktopShutdown, {
          request: Effect.sync(() => {
            events.push("shutdown.request");
          }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
          awaitRequest: Deferred.await(shutdownRequested),
          markComplete: Deferred.succeed(shutdownCompleted, undefined).pipe(Effect.asVoid),
          awaitComplete: Deferred.await(shutdownCompleted),
          isComplete: Deferred.isDone(shutdownCompleted),
        });

        const base = Layer.mergeAll(
          makeHarness({ platform: "linux", env: noFeed }).layer,
          fsLayer,
          DesktopUpdatePolicy.layerTest(),
          Layer.succeed(DesktopAlwaysOn.DesktopAlwaysOn, {
            isAlwaysOn: () => Effect.succeed(true),
          }),
          Layer.succeed(DesktopNetworkCost.DesktopNetworkCost, {
            isMetered: () => Effect.succeed(false),
          }),
          electronAppLayer,
          electronWindowLayer,
          desktopWindowLayer,
          electronThemeLayer,
          shutdownLayer,
          DesktopLifecycle.layer,
        );

        const updatesLayer = Layer.effect(DesktopUpdates.DesktopUpdates, DesktopUpdates.make).pipe(
          Layer.provide(DesktopDirInstallUpdates.layer),
          Layer.provideMerge(base),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register(updates.isInstallActive);
            yield* updates.configure;

            deploySha = "sha-b";
            const downloaded = yield* untilDownloaded;
            yield* updates.check("menu");
            yield* Fiber.join(downloaded);

            const installFiber = yield* Effect.forkChild(updates.install);
            yield* Deferred.await(shutdownRequested);
            yield* Deferred.succeed(shutdownCompleted, undefined);
            const result = yield* Fiber.join(installFiber);

            assert.isTrue(result.accepted);
            assert.deepEqual(events, [
              "window.flushBounds",
              "window.destroyAll",
              "shutdown.request",
              "app.relaunch",
              "app.exit(0)",
            ]);
            assert.deepEqual(relaunchOptions, {
              execPath: "/opt/t3code/t3code",
              args: ["--password-store=gnome-libsecret"],
            });
          }),
        ).pipe(
          Effect.provide(updatesLayer),
          Effect.provideService(HostProcess.ExecutablePath, "/opt/t3code/t3code"),
          Effect.provideService(HostProcess.Arguments, [
            "/opt/t3code/t3code",
            "--password-store=gnome-libsecret",
            "t3code://open?x=1",
          ]),
        );
      }),
  );

  it.effect("still relaunches after the shutdown timeout if shutdown stalls", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      let deploySha = "sha-a";

      const fsLayer = FileSystem.layerNoop({
        exists: () => Effect.succeed(false),
        readFileString: (path) =>
          path.endsWith(DesktopDirInstallUpdates.DIR_DEPLOY_MARKER_FILE)
            ? Effect.succeed(deploySha)
            : Effect.fail(
                PlatformError.systemError({
                  module: "FileSystem",
                  method: "readFileString",
                  _tag: "NotFound",
                  pathOrDescriptor: path,
                }),
              ),
        stat: () =>
          Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "stat",
              _tag: "NotFound",
              pathOrDescriptor: "/opt/t3code/t3code",
            }),
          ),
        makeDirectory: () => Effect.void,
        writeFileString: () => Effect.void,
        rename: () => Effect.void,
        remove: () => Effect.void,
      });

      const base = Layer.mergeAll(
        makeHarness({ platform: "linux", env: noFeed }).layer,
        fsLayer,
        DesktopUpdatePolicy.layerTest(),
        Layer.succeed(DesktopAlwaysOn.DesktopAlwaysOn, {
          isAlwaysOn: () => Effect.succeed(true),
        }),
        Layer.succeed(DesktopNetworkCost.DesktopNetworkCost, {
          isMetered: () => Effect.succeed(false),
        }),
        Layer.mock(ElectronApp.ElectronApp, {
          relaunch: () =>
            Effect.sync(() => {
              events.push("app.relaunch");
            }),
          exit: (code) =>
            Effect.sync(() => {
              events.push(`app.exit(${code})`);
            }),
        }),
        Layer.mock(ElectronWindow.ElectronWindow, {
          sendAll: () => Effect.void,
          destroyAll: Effect.void,
        }),
        Layer.mock(DesktopWindow.DesktopWindow, {
          flushMainWindowBounds: Effect.void,
        }),
        DesktopShutdown.layer,
      );

      const updatesLayer = Layer.effect(DesktopUpdates.DesktopUpdates, DesktopUpdates.make).pipe(
        Layer.provide(DesktopDirInstallUpdates.layer),
        Layer.provideMerge(base),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          deploySha = "sha-b";
          const downloaded = yield* untilDownloaded;
          yield* updates.check("menu");
          yield* Fiber.join(downloaded);

          const installFiber = yield* Effect.forkChild(updates.install);
          yield* TestClock.adjust("10 seconds");
          const result = yield* Fiber.join(installFiber);

          assert.isTrue(result.accepted);
          assert.deepEqual(events, ["app.relaunch", "app.exit(0)"]);
        }),
      ).pipe(
        Effect.provide(updatesLayer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/t3code/t3code"),
        Effect.provideService(HostProcess.Arguments, ["/opt/t3code/t3code"]),
      );
    }),
  );
});
