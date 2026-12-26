// oxlint-disable effecttsgo/node-builtin-import -- The status check needs a real local HTTP server.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { antigravityServerTokenEnvironment } from "../antigravityServerTokenFork.ts";
import { makeAntigravityMcpStartup } from "./AntigravityMcpStartupFork.ts";

/** A profile with one server, and an agy that refuses requests without its token. */
const makeAgy = Effect.fn(function* (
  answer: (request: number) => { readonly code: number; readonly status?: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(profile, "config"));
  yield* fs.writeFileString(
    path.join(profile, "config", "mcp_config.json"),
    '{"mcpServers":{"company":{"command":"x"}}}',
  );
  const logFile = path.join(profile, "agy.log");
  const token = antigravityServerTokenEnvironment(logFile).ANTIGRAVITY_SERVER_CSRF_TOKEN;
  let requests = 0;
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const listener = NodeHttp.createServer((request, response) => {
            requests += 1;
            const { code, status } = answer(requests);
            response.statusCode = request.headers["x-codeium-csrf-token"] === token ? code : 401;
            response.setHeader("Content-Type", "application/json");
            response.end(`{"states":[{"spec":{"serverName":"company"},"status":"${status}"}]}`);
          });
          listener.listen(0, "127.0.0.1", () => resolve(listener));
        }),
    ),
    (listener) =>
      Effect.sync(() => {
        listener.close();
        listener.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");
  yield* fs.writeFileString(
    logFile,
    `I1225 12:00:00.000000 1 server.go:1863] Language server listening on random port at ${address.port} for HTTP\n`,
  );
  return { profile, logFile, requests: () => requests };
});

const prompt = { prompt: [{ type: "text" as const, text: "hello" }] };

describe("makeAntigravityMcpStartup", () => {
  it.live("keeps waiting when agy refuses the status check", () =>
    Effect.gen(function* () {
      const agy = yield* makeAgy((request) =>
        request === 1 ? { code: 401 } : { code: 200, status: "MCP_SERVER_STATUS_READY" },
      );
      const startup = makeAntigravityMcpStartup(yield* Effect.scope);
      yield* startup.waitForAntigravityProfileMcpServers(agy.profile, agy.logFile);
      assert.equal(agy.requests(), 2);
      assert.deepEqual(startup.withMcpNote(prompt), prompt);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("names a server that misses the limit, and does not wait for it again", () =>
    Effect.gen(function* () {
      const agy = yield* makeAgy(() => ({ code: 200, status: "MCP_SERVER_STATUS_PENDING" }));
      const first = makeAntigravityMcpStartup(yield* Effect.scope, 500);
      yield* first.waitForAntigravityProfileMcpServers(agy.profile, agy.logFile);
      const noted = first.withMcpNote(prompt).prompt;
      assert.lengthOf(noted, 2);
      assert.include(JSON.stringify(noted[1]), "company");
      assert.lengthOf(
        first.withMcpNote(prompt).prompt,
        2,
        "the next turn starts too early as well",
      );

      const next = makeAntigravityMcpStartup(yield* Effect.scope);
      const startedAt = yield* Clock.currentTimeMillis;
      yield* next.waitForAntigravityProfileMcpServers(agy.profile, agy.logFile);
      assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 5_000);
      assert.lengthOf(next.withMcpNote(prompt).prompt, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
