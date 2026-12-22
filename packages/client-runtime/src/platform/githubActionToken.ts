import * as Clock from "effect/Clock";
import * as Semaphore from "effect/Semaphore";
import { authorizeGitHub, renewGitHub } from "./githubDeviceFlow.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import type { ConnectionTransientError } from "../connection/model.ts";
import type { ConnectionCatalogDocument } from "./storageDocument.ts";

export function makeGitHubActionToken(
  catalog: {
    readonly read: Effect.Effect<ConnectionCatalogDocument, ConnectionTransientError>;
    readonly readStored?: Effect.Effect<ConnectionCatalogDocument, ConnectionTransientError>;
    readonly update: (
      transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument,
    ) => Effect.Effect<void, ConnectionTransientError>;
  },
  options: { request?: typeof fetch; cli?: (() => Promise<string | null>) | undefined } = {},
) {
  const stored = catalog.readStored ?? catalog.read;
  const replace = (fields: Partial<ConnectionCatalogDocument>) =>
    catalog.update(({ githubActionToken: _, githubOAuth: _oauth, githubCli: _cli, ...rest }) => ({
      ...rest,
      ...fields,
    }));
  const save = (value: string) => replace(value.trim() ? { githubActionToken: value.trim() } : {});
  const cliToken = Effect.tryPromise({
    try: async () => {
      const token = await options.cli?.();
      if (!token) throw new Error("GitHub CLI unavailable");
      return token;
    },
    catch: () => "GitHubCliUnavailable" as const,
  });
  const lock = Semaphore.makeUnsafe(1);
  let current: Redacted.Redacted<string> | null = null;
  let fromCli = false;
  let renewed: { from: string; fresh: Awaited<ReturnType<typeof renewGitHub>> } | null = null;
  const cached = stored.pipe(
    Effect.map((doc) =>
      current &&
      (doc.githubCli ? fromCli : !fromCli && doc.githubActionToken === Redacted.value(current))
        ? current
        : null,
    ),
  );
  const readLocked = Semaphore.withPermits(
    lock,
    1,
  )(
    Effect.gen(function* () {
      const doc = yield* stored;
      let token = doc.githubActionToken;
      const oauth = doc.githubOAuth;
      if (doc.githubCli) token = yield* cliToken;
      else if (oauth && (!token || oauth.expiresAt <= (yield* Clock.currentTimeMillis) + 120000)) {
        // The old refresh token is already dead, so a pair that failed to save must be reused.
        if (renewed?.from !== oauth.refreshToken)
          renewed = {
            from: oauth.refreshToken,
            fresh: yield* Effect.tryPromise({
              try: (signal) =>
                renewGitHub(options.request ?? fetch, oauth.clientId, oauth.refreshToken, signal),
              catch: () => "GitHubRenewalFailed" as const,
            }).pipe(Effect.timeout("30 seconds")),
          };
        const { fresh } = renewed;
        yield* catalog.update((latest) =>
          latest.githubOAuth?.refreshToken === oauth.refreshToken
            ? { ...latest, ...fresh }
            : latest,
        );
        if ((yield* stored).githubOAuth?.refreshToken !== fresh.githubOAuth.refreshToken)
          return yield* Effect.fail("GitHubAccountChanged" as const);
        renewed = null;
        token = fresh.githubActionToken;
      }
      fromCli = Boolean(doc.githubCli);
      if (!token) current = null;
      else if (!current || Redacted.value(current) !== token) current = Redacted.make(token);
      return current;
    }),
  );
  // GitHub invalidates the refresh token when it answers, so a caller that goes away (a closed
  // PR panel) must not stop the new pair from being saved.
  const read = Effect.forkDetach(readLocked).pipe(Effect.flatMap(Fiber.join));
  return {
    read,
    cached,
    save,
    stored,
    useCli: options.cli
      ? () => Effect.runPromise(cliToken.pipe(Effect.flatMap(() => replace({ githubCli: true }))))
      : undefined,
    signIn: async (clientId: string, show: (code: string) => void, signal: AbortSignal) => {
      const fresh = await authorizeGitHub(options.request ?? fetch, clientId.trim(), show, signal);
      if (!signal.aborted) await Effect.runPromise(replace(fresh));
    },
  };
}

export const GitHubActionToken = Context.Reference<ReturnType<typeof makeGitHubActionToken> | null>(
  "t3/GitHubActionToken",
  { defaultValue: () => null },
);

const saveToken = (store: ReturnType<typeof makeGitHubActionToken>, value: string) =>
  Effect.runPromise(store.save(value));

// Public OAuth App identifier shared by native builds and OTA updates.
const forkGitHubClientId = "Ov23liiyNXfqiK5rYaqs";

export const githubActionTokenSettings = Effect.gen(function* () {
  const store = yield* GitHubActionToken;
  if (!store) return null;
  const doc = yield* store.stored;
  return {
    saved: Boolean(doc.githubActionToken || doc.githubCli || doc.githubOAuth),
    cli: doc.githubCli,
    useCli: store.useCli,
    connected: Boolean(doc.githubOAuth),
    signIn: (show: (code: string) => void, signal: AbortSignal) =>
      store.signIn(forkGitHubClientId, show, signal),
    save: (value: string) => saveToken(store, value),
  };
});
