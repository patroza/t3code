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
