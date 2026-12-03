import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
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
