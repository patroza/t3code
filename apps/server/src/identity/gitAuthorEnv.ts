import { applyThreadGitAuthor } from "@t3tools/provider-core/server/ThreadGitAuthor";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Author variables the server's own git commands run with; empty outside a thread's action. */
export const GitAuthorEnv = Context.Reference<NodeJS.ProcessEnv>(
  "t3/identity/gitAuthorEnv/GitAuthorEnv",
  { defaultValue: () => ({}) },
);

/** Runs the server's git commands in `effect` as the thread's person, when one is known. */
export const withThreadGitAuthor =
  (threadId: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideServiceEffect(effect, GitAuthorEnv, applyThreadGitAuthor({}, threadId));

// Codex shares one app-server across people. Only the thread shell may inherit
// its person's author. Leave the committer and unmapped threads at host defaults.
export const codexAuthorConfig = Effect.fn("codexAuthorConfig")(function* (
  threadId: string | null,
) {
  const author = yield* applyThreadGitAuthor({}, threadId ?? undefined);
  return Object.fromEntries(
    Object.entries(author).flatMap(([key, value]) =>
      value === undefined ? [] : [[`shell_environment_policy.set.${key}`, value]],
    ),
  );
});
