import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const OAuthToken = Schema.Struct({ id_token_email: Schema.optional(Schema.String) });
const decodeOAuthToken = Schema.decodeUnknownOption(Schema.fromJsonString(OAuthToken));

/**
 * Names the signed-in Google account on an Antigravity usage read, so the same account on several
 * servers is counted once. Each server signs in apart, so the tokens differ; the account's email
 * does not. Only its hash leaves the server, and only on a read the user allowed.
 */
export const withAntigravityAccountFingerprint = Effect.fn("withAntigravityAccountFingerprint")(
  function* (
    probe: Effect.Effect<ServerProviderUsageLimits>,
    input: {
      readonly profileDirectory: string;
      readonly fileSystem: FileSystem.FileSystem;
      readonly path: Path.Path;
      readonly digest: Digest.Digest["Service"];
    },
  ) {
    const limits: ServerProviderUsageLimits = yield* probe;
    if (limits.unavailable || limits.needsUsageAccess || limits.credentialFingerprint) {
      return limits;
    }
    const token = yield* input.fileSystem
      .readFileString(
        input.path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      )
      .pipe(Effect.orElseSucceed(() => ""));
    const email = Option.getOrUndefined(decodeOAuthToken(token))
      ?.id_token_email?.trim()
      .toLowerCase();
    if (!email) return limits;
    return yield* input.digest
      .digest(Digest.sha256, new TextEncoder().encode(`antigravity-account\0${email}`))
      .pipe(
        Effect.map((hash) => ({ ...limits, credentialFingerprint: Hex.encode(hash) })),
        Effect.orElseSucceed(() => limits),
      );
  },
);
