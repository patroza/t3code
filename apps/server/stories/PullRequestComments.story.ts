import { describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as PullRequestCommentsFork from "../src/orchestration-v2/PullRequestCommentsFork.ts";
import { commentRules } from "../src/orchestration-v2/pullRequestCommentRulesFork.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

const key = { host: "github.com", repository: "acme/app", number: 1 };
const url = "https://github.com/acme/app/pull/1";

const makeFixture = () => {
  let projections: ProjectionStore.ProjectionStoreV2["Service"] | undefined;
  const story = Story.make({
    name: "pull-request-comments",
    providers: { codex: { driver: "codex" } },
    wrapProjectionStore: (store) => {
      projections = store;
      return store;
    },
  });
  /** The thread's pull request is open, and the user just reviewed it. */
  const reviewed = (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "the user reviews its pull request",
    threadId,
    build: Effect.fnUntraced(function* (ctx, tid) {
      const now = yield* Clock.currentTimeMillis;
      const at = DateTime.formatIso(DateTime.makeUnsafe(now));
      yield* ctx.orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: ctx.nextCommandId("link"),
        threadId: tid,
        ...key,
        url,
        source: "created",
      });
      yield* ctx.orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: ctx.nextCommandId("sync"),
        threadId: tid,
        ...key,
        snapshot: {
          state: "open",
          title: "Change",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: at,
          syncedAt: at,
        },
        stack: null,
      });
      const { sweep } = yield* PullRequestCommentsFork.make(
        {
          readRemarks: () =>
            Effect.succeed([
              {
                id: "review-1",
                reviewState: "COMMENTED",
                author: { id: 7, login: "owner", isBot: false },
                ownAccount: false,
                editedByOther: false,
                at,
                url,
                body: "Use the other table",
                lines: [],
                omittedLines: 0,
                reactTo: "review-1",
                permission: null,
                seenBy: [],
              },
            ]),
          setReaction: () => Effect.void,
        },
        commentRules({
          T3CODE_FEATURE_FLAGS: "pr_comments_to_thread=true",
          T3CODE_PR_ORDERS_FROM: "7",
        })!,
        0,
      ).pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, ctx.orchestrator),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections!),
      );
      yield* sweep;
      return {
        type: "thread.auto-settle.set" as const,
        commandId: ctx.nextCommandId("noop"),
        threadId: tid,
        enabled: true,
      };
    }, Effect.orDie),
  });
  return { story, reviewed };
};

describe("comments on a pull request", () => {
  it.effect("reach a thread in the middle of its turn", () => {
    const { story, reviewed } = makeFixture();
    const worker = Thread.ref("worker");
    return story(
      Story.runningTurn(worker, "build it"),
      Story.when(reviewed(worker)),
      Story.call(Provider.steerTurn, { threadId: worker, text: /> Use the other table/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(worker, ["running"]),
    );
  });
});
