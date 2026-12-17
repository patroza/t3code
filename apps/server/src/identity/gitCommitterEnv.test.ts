import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadGitCommitter } from "@t3tools/provider-core/server/ThreadGitCommitter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { withThreadGitCommitter } from "./gitCommitterEnv.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-committer-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const committers = ThreadGitCommitter.of({
  resolve: (threadId) =>
    Effect.succeed(
      threadId === "mapped" ? { name: "Pat Roza", email: "pat@example.com" } : undefined,
    ),
});

it.layer(layerTest)("withThreadGitCommitter", (it) => {
  it.effect("the server's commit carries the thread's person as committer, not as author", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-committer-" });
      const git = (args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "gitCommitterEnv.test", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      yield* git(["init"]);
      yield* git(["config", "user.name", "Checkout User"]);
      yield* git(["config", "user.email", "checkout@example.com"]);
      const commit = (file: string, threadId: string) =>
        fileSystem
          .writeFileString(path.join(cwd, file), "x\n")
          .pipe(
            Effect.andThen(driver.commit(cwd, `add ${file}`, "", { stage: { filePaths: [file] } })),
            withThreadGitCommitter(threadId),
            Effect.andThen(git(["log", "-1", "--format=%an <%ae> / %cn <%ce>"])),
          );

      assert.equal(
        yield* commit("a.txt", "mapped"),
        "Checkout User <checkout@example.com> / Pat Roza <pat@example.com>",
      );
      assert.equal(
        yield* commit("b.txt", "unmapped"),
        "Checkout User <checkout@example.com> / Checkout User <checkout@example.com>",
      );
    }).pipe(Effect.scoped, Effect.provideService(ThreadGitCommitter, committers)),
  );
});
