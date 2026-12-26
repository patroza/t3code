import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ThreadGitAuthor } from "@t3tools/provider-core/server/ThreadGitAuthor";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import { makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";
import { ServerConfig } from "../config.ts";
import { makeCodexAdapter } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makeFakeCodexClient } from "../orchestration-v2/Adapters/CodexFakeClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexSampleUsage from "../usage/CodexSampleUsage.ts";

const settings = Schema.decodeSync(CodexSettings)({});

it.effect("one Codex session keeps git authors separate on start and resume", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeCodexClient();
    const serverConfig = yield* makeReplayServerConfig("codex-author");
    const adapter = yield* makeCodexAdapter({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      settings,
      environment: { GIT_COMMITTER_NAME: "bot" },
      clientFactory: {
        open: ({ environment }) => {
          assert.isUndefined(environment.GIT_AUTHOR_EMAIL);
          assert.isUndefined(environment.GIT_AUTHOR_NAME);
          assert.equal(environment.GIT_COMMITTER_NAME, "bot");
          return Effect.succeed(fake.client);
        },
      },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig,
      sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
        Effect.provide(CodexSampleUsage.layer),
        Effect.provideService(ServerConfig, serverConfig),
      ),
    });
    const harness = yield* AdapterHarness.open(adapter, { threadId: ThreadId.make("alice") });
    const first = yield* harness.ensureThread();
    yield* harness.ensureThread({ threadId: ThreadId.make("bob") });
    yield* harness.ensureThread({ threadId: ThreadId.make("unknown") });
    yield* first.resume();
    const authors = fake.controller
      .requests()
      .filter(({ method }) => method === "thread/start" || method === "thread/resume")
      .map(({ params }) => {
        const config = Predicate.hasProperty(params, "config") ? params.config : undefined;
        const read = (key: string) =>
          Predicate.hasProperty(config, key) ? config[key] : undefined;
        return [
          read("shell_environment_policy.set.GIT_AUTHOR_NAME"),
          read("shell_environment_policy.set.GIT_AUTHOR_EMAIL"),
        ];
      });
    assert.deepEqual(authors, [
      ["alice", "alice@example.com"],
      ["bob", "bob@example.com"],
      [undefined, undefined],
      ["alice", "alice@example.com"],
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest())),
    Effect.provideService(
      ThreadGitAuthor,
      ThreadGitAuthor.of({
        resolve: (id) =>
          Effect.succeed(id === "unknown" ? undefined : { name: id, email: id + "@example.com" }),
      }),
    ),
  ),
);
