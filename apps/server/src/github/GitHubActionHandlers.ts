import type { PullRequestError } from "../pullRequest/PullRequestService.ts";
import { githubActionMethods } from "@t3tools/contracts/githubActionRpc";
import {
  PullRequestOperationError,
  type PullRequestActionInput,
  type PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import * as GitHubAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type * as Redacted from "effect/Redacted";

export const actionToken = Context.Reference<Redacted.Redacted<string> | undefined>(
  "t3/github/actionToken",
  { defaultValue: () => undefined },
);

// Strip the credential before the handler constructs any service input, sync event or cache key.
// Only withRoutingCredential pins it, leaving post-action sync on the host account.
export function withGitHubActionHandlers<
  H extends Record<
    (typeof githubActionMethods)[number],
    (...args: never[]) => Effect.Effect<unknown, PullRequestError>
  >,
>(handlers: H): H {
  const wrapped = { ...handlers };
  for (const tag of githubActionMethods) {
    const handler = handlers[tag] as (
      ...args: unknown[]
    ) => Effect.Effect<unknown, PullRequestError>;
    Object.assign(wrapped, {
      [tag]: (payload: { githubActionToken?: Redacted.Redacted<string> }, ...args: unknown[]) => {
        const { githubActionToken, ...input } = payload;
        const result = handler(input, ...args);
        if (githubActionToken === undefined) return result;
        return Effect.provideService(result, actionToken, githubActionToken);
      },
    });
  }
  return wrapped;
}

export const checkAdminMerge =
  (input: PullRequestActionInput, kind: string) => (viewer: PullRequestViewerPermissions) =>
    !input.adminMerge
      ? Effect.void
      : GitHubAuth.usesClientPin.pipe(
          Effect.flatMap((personal) =>
            input.action === "merge" &&
            input.stackNumber === undefined &&
            input.expectedHeadSha &&
            viewer.adminMerge &&
            kind === "github" &&
            personal
              ? Effect.void
              : Effect.fail(
                  new PullRequestOperationError({
                    operation: "runAction",
                    detail:
                      "Admin merge requires a personal GitHub administrator account and a confirmed head commit.",
                  }),
                ),
          ),
        );
