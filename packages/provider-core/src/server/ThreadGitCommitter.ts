import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export interface GitCommitter {
  readonly name: string;
  readonly email: string;
}

/** The person whose name and email a thread's agent commits as, when the server knows one. */
export class ThreadGitCommitter extends Context.Service<
  ThreadGitCommitter,
  {
    readonly resolve: (threadId: string) => Effect.Effect<GitCommitter | undefined>;
  }
>()("@t3tools/provider-core/server/ThreadGitCommitter") {}

/**
 * Git reads the committer from these variables before `user.name` / `user.email`, so the
 * author stays whatever the checkout configures.
 */
export const withGitCommitter = (
  environment: NodeJS.ProcessEnv,
  committer: GitCommitter | undefined,
): NodeJS.ProcessEnv =>
  committer === undefined
    ? environment
    : {
        ...environment,
        GIT_COMMITTER_NAME: committer.name,
        GIT_COMMITTER_EMAIL: committer.email,
      };

export const applyThreadGitCommitter = Effect.fn("applyThreadGitCommitter")(function* (
  environment: NodeJS.ProcessEnv,
  threadId: string | undefined,
) {
  if (threadId === undefined) return environment;
  const committers = yield* Effect.serviceOption(ThreadGitCommitter);
  if (Option.isNone(committers)) return environment;
  return withGitCommitter(environment, yield* committers.value.resolve(threadId));
});
