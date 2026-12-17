import { applyThreadGitCommitter } from "@t3tools/provider-core/server/ThreadGitCommitter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Committer variables the server's own git commands run with; empty outside a thread's action. */
export const GitCommitterEnv = Context.Reference<NodeJS.ProcessEnv>(
  "t3/identity/gitCommitterEnv/GitCommitterEnv",
  { defaultValue: () => ({}) },
);

/** Runs the server's git commands in `effect` as the thread's person, when one is known. */
export const withThreadGitCommitter =
  (threadId: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideServiceEffect(effect, GitCommitterEnv, applyThreadGitCommitter({}, threadId));
