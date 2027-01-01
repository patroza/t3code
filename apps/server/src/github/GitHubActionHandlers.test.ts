import { expect, it } from "@effect/vitest";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import { githubActionMethods, githubActionWrites } from "@t3tools/contracts/githubActionRpc";
import { WsRpcGroup, WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { actionToken, withGitHubActionHandlers } from "./GitHubActionHandlers.ts";

it("covers every guarded PR write and keeps tokens off background RPCs", () => {
  const writes = Object.entries(CLIENT_GUARDED_RPC_SCOPES)
    .filter(
      ([tag, scope]) => tag.startsWith("pullRequests.") && scope === AuthSourceControlWriteScope,
    )
    .map(([tag]) => tag);
  expect(new Set(githubActionWrites)).toEqual(new Set(writes));
  const personal = new Set<string>(githubActionMethods);
  for (const [tag, rpc] of WsRpcGroup.requests) {
    if (!tag.startsWith("pullRequests.")) continue;
    const schema = rpc.payloadSchema;
    expect(
      "fields" in schema && Object.hasOwn(schema.fields as object, "githubActionToken"),
      tag,
    ).toBe(personal.has(tag));
  }
});

it.effect("decodes the wire token, strips it before dispatch and isolates concurrent calls", () =>
  Effect.gen(function* () {
    const handler = (input: object) => Effect.map(actionToken, (token) => ({ input, token }));
    const handlers = withGitHubActionHandlers(
      Object.fromEntries(githubActionMethods.map((tag) => [tag, handler])) as Record<
        (typeof githubActionMethods)[number],
        typeof handler
      >,
    );
    const ref = {
      projectId: "repo",
      host: "github.com",
      repository: "owner/repo",
      number: 3,
      body: "test",
    };
    const tag = WS_METHODS.pullRequestsComment;
    const schema = WsRpcGroup.requests.get(tag)!.payloadSchema;
    const decode = Schema.decodeUnknownEffect(schema as Schema.Decoder<object>);
    const [personal, host] = yield* Effect.all(
      [handlers[tag](yield* decode({ ...ref, githubActionToken: "dummy" })), handlers[tag](ref)],
      { concurrency: 2 },
    );
    expect(personal.input).toEqual(ref);
    expect(personal.token && Redacted.value(personal.token)).toBe("dummy");
    expect(host.token).toBeUndefined();
  }),
);
