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
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as DesktopLifecycle from "../app/DesktopLifecycle.ts";
import * as DesktopNetworkCost from "../app/DesktopNetworkCost.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as DesktopState from "../app/DesktopState.ts";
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

const makeRelaunchHarness = (options: {
  readonly platform: "linux" | "win32";
  readonly executable: string;
  readonly relaunchError?: unknown;
}) => {
  const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const events: Array<string> = [];
  let deploySha = "sha-a";
  let relaunchOptions: Electron.RelaunchOptions | undefined;

  const fsLayer = FileSystem.layerNoop({
    exists: (path) =>
      Effect.succeed(
        options.platform === "win32" &&
          path.endsWith(DesktopDirInstallUpdates.DIR_DEPLOY_MARKER_FILE),
      ),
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
          pathOrDescriptor: options.executable,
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
    relaunch: (opts) =>
      options.relaunchError !== undefined
        ? Effect.die(options.relaunchError)
        : Effect.sync(() => {
            relaunchOptions = opts;
            events.push("app.relaunch");
          }),
    onBeforeQuitForUpdate: (listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          appListeners.set("before-quit-for-update", listener);
        }),
        () =>
          Effect.sync(() => {
            appListeners.delete("before-quit-for-update");
          }),
      ).pipe(Effect.asVoid),
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          appListeners.set(eventName, listener as unknown as (...args: readonly unknown[]) => void);
        }),
        () =>
          Effect.sync(() => {
            appListeners.delete(eventName);
          }),
      ).pipe(Effect.asVoid),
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

  const emitBeforeQuitForUpdate = Effect.sync(() => {
    events.push("emit.before-quit-for-update");
    appListeners.get("before-quit-for-update")?.();
  });

  const base = Layer.mergeAll(
    makeHarness({ platform: options.platform, env: noFeed }).layer,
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
    DesktopShutdown.layer,
    DesktopLifecycle.layer(() => {}),
    Layer.succeed(DesktopDirInstallUpdates.EmitBeforeQuitForUpdate, emitBeforeQuitForUpdate),
  );

  const layer = Layer.effect(DesktopUpdates.DesktopUpdates, DesktopUpdates.make).pipe(
    Layer.provide(DesktopDirInstallUpdates.layer),
    Layer.provideMerge(base),
  );

  return {
    layer,
    events,
    getRelaunchOptions: () => relaunchOptions,
    setDeploySha: (sha: string) => {
      deploySha = sha;
    },
  };
};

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
    "quits normally on Linux after scoped shutdown removes DesktopLifecycle's before-quit guard",
    () => {
      const harness = makeRelaunchHarness({
        platform: "linux",
        executable: "/opt/t3code/t3code",
      });
      return Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const shutdown = yield* DesktopShutdown.DesktopShutdown;
        const appReady = yield* Deferred.make<void>();

        // Mirror DesktopApp.scopedProgram: finalizer #1 marks shutdown complete AFTER
        // lifecycle.register's scoped listeners are removed in LIFO order.
        const appFiber = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => shutdown.markComplete);
            yield* lifecycle.register(updates.isInstallActive);
            yield* updates.configure;
            yield* Deferred.succeed(appReady, undefined);
            yield* shutdown.awaitRequest;
          }),
        ).pipe(Effect.forkChild);

        yield* Deferred.await(appReady);
        harness.setDeploySha("sha-b");
        const downloaded = yield* untilDownloaded;
        yield* updates.check("menu");
        yield* Fiber.join(downloaded);

        const result = yield* updates.install;
        yield* Fiber.join(appFiber);

        assert.isTrue(result.accepted);
        assert.deepEqual(harness.events, [
          "app.relaunch",
          "window.flushBounds",
          "window.destroyAll",
          "app.quit",
          "app.quit-allowed",
        ]);
        assert.deepEqual(harness.getRelaunchOptions(), {
          execPath: "/opt/t3code/t3code",
          args: ["--password-store=gnome-libsecret"],
        });
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/t3code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/t3code/t3code",
          "--password-store=gnome-libsecret",
          "t3code://open?x=1",
        ]),
      );
    },
  );

  it.effect("leaves the app usable if electronApp.relaunch fails before teardown", () => {
    const harness = makeRelaunchHarness({
      platform: "linux",
      executable: "/opt/t3code/t3code",
      relaunchError: new Error("relaunch failed"),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const state = yield* DesktopState.DesktopState;
        yield* lifecycle.register(updates.isInstallActive);
        yield* updates.configure;

        harness.setDeploySha("sha-b");
        const downloaded = yield* untilDownloaded;
        yield* updates.check("menu");
        yield* Fiber.join(downloaded);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.deepEqual(harness.events, []);
        assert.isFalse(yield* Ref.get(state.quitting));
        assert.isFalse(yield* updates.isInstallActive);
        assert.equal((yield* updates.getState).errorContext, "install");
      }),
    ).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(HostProcess.ExecutablePath, "/opt/t3code/t3code"),
      Effect.provideService(HostProcess.Arguments, ["/opt/t3code/t3code"]),
    );
  });

  it.effect(
    "on shutdown timeout emits before-quit-for-update before quit and falls back to exit(0)",
    () => {
      const harness = makeRelaunchHarness({
        platform: "linux",
        executable: "/opt/t3code/t3code",
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          // Register lifecycle in a scope that never closes, simulating a stalled shutdown.
          yield* lifecycle.register(updates.isInstallActive);
          yield* updates.configure;

          harness.setDeploySha("sha-b");
          const downloaded = yield* untilDownloaded;
          yield* updates.check("menu");
          yield* Fiber.join(downloaded);

          const installFiber = yield* Effect.forkChild(updates.install);
          yield* TestClock.adjust("10 seconds");
          // before-quit-for-update lets app.quit proceed without calling exit(0) immediately.
          assert.include(harness.events, "emit.before-quit-for-update");
          assert.include(harness.events, "app.quit-allowed");
          assert.notInclude(harness.events, "app.exit(0)");

          // Only if app.quit itself stalls past the grace period does exit(0) run.
          yield* TestClock.adjust("2 seconds");
          const result = yield* Fiber.join(installFiber);
          assert.isTrue(result.accepted);
          assert.deepEqual(harness.events.slice(-5), [
            "emit.before-quit-for-update",
            "window.destroyAll",
            "app.quit",
            "app.quit-allowed",
            "app.exit(0)",
          ]);
        }),
      ).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/t3code/t3code"),
        Effect.provideService(HostProcess.Arguments, ["/opt/t3code/t3code"]),
      );
    },
  );

  it.effect("keeps Windows directory installs on the ordinary relaunch + quit path", () => {
    const harness = makeRelaunchHarness({
      platform: "win32",
      executable: "C:\\T3 Code\\T3 Code.exe",
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.setDeploySha("sha-b");
        const downloaded = yield* untilDownloaded;
        yield* updates.check("menu");
        yield* Fiber.join(downloaded);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.deepEqual(harness.events, ["app.relaunch", "app.quit", "app.quit-allowed"]);
        assert.deepEqual(harness.getRelaunchOptions(), {
          execPath: "C:\\T3 Code\\T3 Code.exe",
          args: [],
        });
      }),
    ).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(HostProcess.ExecutablePath, "C:\\T3 Code\\T3 Code.exe"),
      Effect.provideService(HostProcess.Arguments, ["C:\\T3 Code\\T3 Code.exe"]),
    );
  });
});
