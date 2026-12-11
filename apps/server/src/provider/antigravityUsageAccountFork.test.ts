import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { withAntigravityAccountFingerprint } from "./antigravityUsageAccountFork.ts";

const CHECKED_AT = "2026-12-11T08:00:00.000Z";
const READ: ServerProviderUsageLimits = {
  checkedAt: CHECKED_AT,
  windows: [{ id: "gemini-5h", kind: "session", label: "Gemini Models · 5-hour", usedPercent: 4 }],
};

const token = (email: string, refresh: string) =>
  JSON.stringify({ auth_method: "oauth", id_token_email: email, token: { refresh } });

const fingerprintOf = Effect.fn("fingerprintOf")(function* (input: {
  readonly token?: string;
  readonly limits?: ServerProviderUsageLimits;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-account-" });
  if (input.token !== undefined) {
    yield* fileSystem.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
    yield* fileSystem.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      input.token,
    );
  }
  const limits = yield* withAntigravityAccountFingerprint(Effect.succeed(input.limits ?? READ), {
    profileDirectory,
    fileSystem,
    path,
    digest,
  });
  return limits.credentialFingerprint;
});

describe("Antigravity usage account", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))((it) => {
    it.effect("names the account the same on every server that signs in to it", () =>
      Effect.gen(function* () {
        const first = yield* fingerprintOf({ token: token("Dev@Example.com", "server-a") });
        const second = yield* fingerprintOf({ token: token("dev@example.com ", "server-b") });
        const other = yield* fingerprintOf({ token: token("other@example.com", "server-a") });
        expect(first).toMatch(/^[0-9a-f]{64}$/);
        expect(second).toBe(first);
        expect(other).not.toBe(first);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves a read without a named account as it was", () =>
      Effect.gen(function* () {
        expect(yield* fingerprintOf({})).toBeUndefined();
        expect(yield* fingerprintOf({ token: "instance-token" })).toBeUndefined();
        expect(yield* fingerprintOf({ token: token(" ", "server-a") })).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("does not read the sign-in for a read that did not happen", () =>
      Effect.gen(function* () {
        const signedIn = token("dev@example.com", "server-a");
        expect(
          yield* fingerprintOf({
            token: signedIn,
            limits: { checkedAt: CHECKED_AT, windows: [], needsUsageAccess: true },
          }),
        ).toBeUndefined();
        expect(
          yield* fingerprintOf({
            token: signedIn,
            limits: {
              checkedAt: CHECKED_AT,
              windows: [],
              unavailable: { reason: "probeFailed" },
            },
          }),
        ).toBeUndefined();
      }).pipe(Effect.scoped),
    );
  });
});
