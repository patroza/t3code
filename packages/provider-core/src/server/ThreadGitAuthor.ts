import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export interface GitAuthor {
  readonly name: string;
  readonly email: string;
}

/** The person whose name and email author a thread's commits, when the server knows one. */
export class ThreadGitAuthor extends Context.Service<
  ThreadGitAuthor,
  {
    readonly resolve: (threadId: string) => Effect.Effect<GitAuthor | undefined>;
  }
>()("@t3tools/provider-core/server/ThreadGitAuthor") {}

/**
 * Git reads the author from these variables before `user.name` / `user.email`. The committer
 * stays whoever the machine configures, so a commit still shows which agent made it.
 */
const withGitAuthor = (
  environment: NodeJS.ProcessEnv,
  author: GitAuthor | undefined,
): NodeJS.ProcessEnv =>
  author === undefined
    ? environment
    : {
        ...environment,
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
      };

export const applyThreadGitAuthor = Effect.fn("applyThreadGitAuthor")(function* (
  environment: NodeJS.ProcessEnv,
  threadId: string | undefined,
) {
  if (threadId === undefined) return environment;
  const authors = yield* Effect.serviceOption(ThreadGitAuthor);
  if (Option.isNone(authors)) return environment;
  return withGitAuthor(environment, yield* authors.value.resolve(threadId));
});
