// oxlint-disable t3code/no-mock-soup-in-tests -- fork test that predates the mock ban; the stubbed services sit outside the behavior under test
// oxlint-disable effecttsgo/node-builtin-import -- RSA keypair generation for offline unit tests.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  GitHubAppInstallationAuthConfig,
  layer as installationAuthLayer,
  withRepositoryAppCredentials,
  type GitHubAppAgentAuthConfig,
} from "./GitHubAppInstallationAuth.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRepositoryAppCredential from "./GitHubRepositoryAppCredential.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const KEY_PATH = "/keys/app.pem";
const KEY = NodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const SINGLE_APP: GitHubAppAgentAuthConfig = {
  mode: "single-app",
  routing: "installed-or-personal",
  app: { appId: "42", privateKeyPath: KEY_PATH, owners: [], repos: [] },
};

/** The App is installed on two organizations, each its own installation; not on `elsewhere`. */
const INSTALLATIONS: Readonly<Record<string, number>> = { "macs-holding": 1, aaaomega: 2 };

function harness(input: {
  readonly config: GitHubAppAgentAuthConfig;
  readonly savedToken?: string;
  /** Answers a repository read with 404 when it carries this token. */
  readonly refuse?: string;
}) {
  const reads: Array<{ readonly path: string; readonly token: string | undefined }> = [];
  const mints: Array<string> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname;
      const token = request.headers.authorization?.replace(/^Bearer /u, "");
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      const installation = /^\/repos\/([^/]+)\/[^/]+\/installation$/u.exec(path);
      if (installation !== null) {
        const id = INSTALLATIONS[installation[1]!];
        return id === undefined ? reply(404, {}) : reply(200, { id });
      }
      const mint = /^\/app\/installations\/(\d+)\/access_tokens$/u.exec(path);
      if (mint !== null) {
        mints.push(mint[1]!);
        return reply(201, {
          token: `installation-${mint[1]}`,
          expires_at: "2099-01-01T00:00:00Z",
        });
      }
      if (path === "/app") return reply(200, { slug: "t3-bot" });
      if (path === "/graphql") {
        return reply(200, {
          errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
        });
      }
      reads.push({ path, token });
      // An installation token has no user of its own.
      if (path === "/user" && token?.startsWith("installation-") === true) {
        return reply(403, { message: "Resource not accessible by integration" });
      }
      if (path === "/user") return reply(200, { id: 7, login: "me" });
      return token === input.refuse ? reply(404, {}) : reply(200, {});
    }),
  );
  const httpLayer = Layer.succeed(HttpClient.HttpClient, http);
  const fingerprint = (host: string, token: string) => `${host}:${token}`;
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.succeed({
          host,
          token: Redacted.make(input.savedToken ?? "host-wide"),
          source: input.savedToken === undefined ? ("gh" as const) : ("settings" as const),
          fingerprint: fingerprint(host, input.savedToken ?? "host-wide"),
        }),
      saved: (host) =>
        Effect.succeed(
          input.savedToken === undefined
            ? Option.none()
            : Option.some({
                host,
                token: Redacted.make(input.savedToken),
                source: "settings" as const,
                fingerprint: fingerprint(host, input.savedToken),
              }),
        ),
      fingerprint: (host, token) => Effect.succeed(fingerprint(host, token)),
      invalidate: () => Effect.void,
    }),
  );
  const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
    enabled: false,
    token: () => Effect.succeedNone,
    invalidate: () => Effect.void,
  });
  const rest = GitHubRest.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(credentials, httpLayer, appSignedOut)),
    Layer.provide(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
  const auth = installationAuthLayer.pipe(
    Layer.provide(Layer.succeed(GitHubAppInstallationAuthConfig, input.config)),
    Layer.provide(
      Layer.succeed(
        FileSystem.FileSystem,
        FileSystem.makeNoop({ readFileString: () => Effect.succeed(KEY) }),
      ),
    ),
    Layer.provide(httpLayer),
  );
  return { layer: Layer.merge(rest, auth), reads, mints };
}

/** A pull request provider whose calls read through the shared GitHub request policy. */
const makeProvider = Effect.gen(function* () {
  const rest = yield* GitHubRest.GitHubRest;
  return {
    kind: "github",
    getChangeRequest: (input: {
      readonly cwd: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }) =>
      rest.rest({
        host: input.host,
        operation: "getChangeRequest",
        path: `repos/${input.repository}/pulls/${input.number}`,
      }),
    getViewer: (input: { readonly cwd: string; readonly host: string }) =>
      rest.rest({ host: input.host, operation: "getViewer", path: "user" }),
    // Like the source control provider, names no repository and reads the bound remote's.
    listChangeRequests: (input: {
      readonly cwd: string;
      readonly headSelector: string;
      readonly context: { readonly remoteName: string; readonly remoteUrl: string };
    }) =>
      rest.rest({
        host: "github.com",
        operation: "listChangeRequests",
        path: `repos/macs-holding/shop/pulls?head=${input.headSelector}`,
      }),
  };
});

/** The real GitHub pull request provider over the harness's REST transport. */
const makePullRequestProvider = GitHubPullRequestProvider.make.pipe(
  Effect.provide(
    GitHubPullRequestApi.layer.pipe(
      Layer.provideMerge(GitHubAppAccess.layer),
      Layer.provide(TestSourceControlHost.layer()),
      Layer.provide(NodeServices.layer),
    ),
  ),
);

const read = (repository: string, number: number) => ({
  cwd: "/work",
  host: "github.com",
  repository,
  number,
});

describe("withRepositoryAppCredentials", () => {
  it.effect("reads each repository with the installation token minted for it", () => {
    const { layer, reads } = harness({ config: SINGLE_APP });
    return Effect.gen(function* () {
      const [provider] = yield* withRepositoryAppCredentials([yield* makeProvider]);
      yield* provider!.getChangeRequest(read("macs-holding/shop", 690));
      yield* provider!.getChangeRequest(read("aaaomega/ops", 7));
      yield* provider!.getChangeRequest(read("elsewhere/lib", 3));
      yield* provider!.getViewer({ cwd: "/work", host: "github.com" });
      expect(reads).toEqual([
        { path: "/repos/macs-holding/shop/pulls/690", token: "installation-1" },
        { path: "/repos/aaaomega/ops/pulls/7", token: "installation-2" },
        // Not installed there, and no repository at all: the host's own credential.
        { path: "/repos/elsewhere/lib/pulls/3", token: "host-wide" },
        { path: "/user", token: "host-wide" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("hands a request GitHub refuses to the App token on to the host's credential", () => {
    const { layer, reads } = harness({ config: SINGLE_APP, refuse: "installation-2" });
    return Effect.gen(function* () {
      const [provider] = yield* withRepositoryAppCredentials([yield* makeProvider]);
      yield* provider!.getChangeRequest(read("aaaomega/ops", 7));
      expect(reads.map(({ token }) => token)).toEqual(["installation-2", "host-wide"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "reads a source control call bound to a git remote with that repository's token",
    () => {
      const { layer, reads } = harness({ config: SINGLE_APP });
      return Effect.gen(function* () {
        const [provider] = yield* withRepositoryAppCredentials([yield* makeProvider]);
        yield* provider!.listChangeRequests({
          cwd: "/work",
          headSelector: "feature",
          context: { remoteName: "origin", remoteUrl: "git@github.com:macs-holding/shop.git" },
        });
        expect(reads).toEqual([
          { path: "/repos/macs-holding/shop/pulls", token: "installation-1" },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("verifies a routed read as the host's account and runs it with the App token", () => {
    const { layer, reads } = harness({ config: SINGLE_APP });
    return Effect.gen(function* () {
      const [provider] = yield* withRepositoryAppCredentials([yield* makePullRequestProvider]);
      const viewer = yield* provider!.withVerifiedCredential!(
        { cwd: "/work", host: "github.com", repository: "macs-holding/shop" },
        (identity) =>
          provider!.getChangeRequestHeadSha!(read("macs-holding/shop", 764)).pipe(
            Effect.as(identity.viewer),
          ),
      );
      expect(viewer).toBe("me");
      expect(reads).toEqual([
        { path: "/user", token: "host-wide" },
        { path: "/repos/macs-holding/shop/pulls/764", token: "installation-1" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a deliberately pinned credential ahead of the App", () => {
    const { layer, reads } = harness({ config: SINGLE_APP });
    return Effect.gen(function* () {
      const [provider] = yield* withRepositoryAppCredentials([yield* makeProvider]);
      yield* provider!.getChangeRequest(read("macs-holding/shop", 690)).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: Redacted.make("agent-pin"),
          credentialFingerprint: "github.com:agent-pin",
        }),
      );
      expect(reads).toEqual([{ path: "/repos/macs-holding/shop/pulls/690", token: "agent-pin" }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a token saved in Settings ahead of the App", () => {
    const { layer, reads, mints } = harness({ config: SINGLE_APP, savedToken: "saved" });
    return Effect.gen(function* () {
      const [provider] = yield* withRepositoryAppCredentials([yield* makeProvider]);
      yield* provider!.getChangeRequest(read("macs-holding/shop", 690));
      expect(reads).toEqual([{ path: "/repos/macs-holding/shop/pulls/690", token: "saved" }]);
      expect(mints).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves the providers untouched without App config", () => {
    const { layer, reads, mints } = harness({ config: { mode: "disabled" } });
    return Effect.gen(function* () {
      const providers = [yield* makeProvider];
      const wrapped = yield* withRepositoryAppCredentials(providers);
      expect(wrapped).toBe(providers);
      yield* wrapped[0]!.getChangeRequest(read("macs-holding/shop", 690));
      expect(reads).toEqual([{ path: "/repos/macs-holding/shop/pulls/690", token: "host-wide" }]);
      expect(mints).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it("keeps GraphQL batches for different repositories apart", () => {
    const target = Context.make(GitHubGraphQlClient.GitHubGraphQlTarget, {
      host: "github.com",
      operation: "getPullRequestSummary",
    });
    const scoped = (key: string) =>
      Context.add(target, GitHubRepositoryAppCredential.RepositoryAppCredential, {
        host: "github.com",
        key,
        credential: Effect.succeedNone,
      });
    expect(GitHubGraphQlClient.batchKey(scoped("github.com\0macs-holding/shop"))).not.toBe(
      GitHubGraphQlClient.batchKey(scoped("github.com\0aaaomega/ops")),
    );
    expect(GitHubGraphQlClient.batchKey(scoped("github.com\0aaaomega/ops"))).toBe(
      GitHubGraphQlClient.batchKey(scoped("github.com\0aaaomega/ops")),
    );
  });
});
