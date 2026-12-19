import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

/**
 * Fork: the GitHub App installation credential for the one repository the running operation
 * concerns. An installation token reaches only its own installation, so a host-wide credential
 * cannot serve repositories in several organizations.
 */
export interface RepositoryAppCredentialScope {
  readonly host: string;
  /** Requests under different scopes never share a GraphQL batch. */
  readonly key: string;
  /** None when the App does not reach the repository; requests then use the host's credential. */
  readonly credential: Effect.Effect<
    Option.Option<{ readonly token: Redacted.Redacted<string>; readonly fingerprint: string }>
  >;
}

export const RepositoryAppCredential = Context.Reference<RepositoryAppCredentialScope | null>(
  "@t3tools/source-control-github/server/GitHubRepositoryAppCredential",
  { defaultValue: () => null },
);

export const forHost = (host: string) =>
  Effect.flatMap(RepositoryAppCredential, (scope) =>
    scope === null || normalizeHost(scope.host) !== normalizeHost(host)
      ? Effect.succeedNone
      : scope.credential,
  );

export const batchKey = <Services>(context: Context.Context<Services>): string | null =>
  Context.getOrElse(context, RepositoryAppCredential, () => null)?.key ?? null;

/**
 * Fork: a pin holding the host's own credential steps aside for the repository's App token, as an
 * unpinned request would. A pin to any other credential (the App sign-in, an agent's App decision,
 * a token saved in Settings) was set deliberately and keeps winning.
 */
export const outrankingPin = <E>(
  host: string,
  pinnedFingerprint: string,
  hostCredential: Effect.Effect<{ readonly fingerprint: string; readonly source: string }, E>,
) =>
  pinnedFingerprint.startsWith("client:")
    ? Effect.succeedNone
    : Effect.flatMap(forHost(host), (forRepository) =>
        Option.isNone(forRepository)
          ? Effect.succeedNone
          : hostCredential.pipe(
              Effect.map((held) =>
                held.source !== "settings" && held.fingerprint === pinnedFingerprint
                  ? forRepository
                  : Option.none(),
              ),
              Effect.orElseSucceed(() => Option.none()),
            ),
      );
