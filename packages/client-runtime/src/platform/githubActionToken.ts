import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { ConnectionTransientError } from "../connection/model.ts";
import type { ConnectionCatalogDocument } from "./storageDocument.ts";

export function makeGitHubActionToken(catalog: {
  readonly read: Effect.Effect<ConnectionCatalogDocument, ConnectionTransientError>;
  readonly readStored?: Effect.Effect<ConnectionCatalogDocument, ConnectionTransientError>;
  readonly update: (
    transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument,
  ) => Effect.Effect<void, ConnectionTransientError>;
}) {
  let current: Redacted.Redacted<string> | null = null;
  const read = (catalog.readStored ?? catalog.read).pipe(
    Effect.map(({ githubActionToken }) => {
      if (!githubActionToken) current = null;
      else if (!current || Redacted.value(current) !== githubActionToken)
        current = Redacted.make(githubActionToken);
      return current;
    }),
  );
  const save = (value: string) =>
    catalog.update(({ githubActionToken: _, ...document }) =>
      value.trim() ? { ...document, githubActionToken: value.trim() } : document,
    );
  return { read, save };
}

export const GitHubActionToken = Context.Reference<ReturnType<typeof makeGitHubActionToken> | null>(
  "t3/GitHubActionToken",
  { defaultValue: () => null },
);

const saveToken = (store: ReturnType<typeof makeGitHubActionToken>, value: string) =>
  Effect.runPromise(store.save(value));

export const githubActionTokenSettings = Effect.gen(function* () {
  const store = yield* GitHubActionToken;
  if (!store) return null;
  return {
    saved: (yield* store.read) !== null,
    save: (value: string) => saveToken(store, value),
  };
});
