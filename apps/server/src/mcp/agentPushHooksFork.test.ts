// oxlint-disable effecttsgo/node-builtin-import -- builds a real git repository with an executable hook
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AGENT_OOM_SCORE_ADJ } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  pullRequestServiceTestLayer,
  v2PullRequestThread,
} from "../../testkit/PullRequestFixtures.ts";
import * as GitManager from "../git/GitManager.ts";
import * as AgentPullRequestEnds from "../orchestration-v2/AgentPullRequestEnds.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const CODEX = ProviderInstanceId.make("codex");
const AT = "2026-08-01T00:00:00.000Z";

const layerSupport = Layer.mergeAll(
  WorkspaceFolders.layer,
  PullRequestWatchService.layer,
  PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
  PullRequestSyncReactor.layer,
).pipe(
  Layer.provideMerge(GitManager.layer),
  Layer.provideMerge(pullRequestServiceTestLayer({})),
  Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-agent-push-" })),
);

// Refuses an agent by the marks its own shell has, and prints them. Anyone else may push.
const HOOK = `#!/bin/sh
cat /proc/self/oom_score_adj > .git/hook-child-score 2>/dev/null
if [ -n "$T3CODE_THREAD_ID$T3_AGENT" ]; then
  echo "agents may not push this: thread=$T3CODE_THREAD_ID agent=$T3_AGENT" >&2
  exit 1
fi
`;

const makeRepository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-push-repo-" });
  const cwd = NodePath.join(root, "checkout");
  const remote = NodePath.join(root, "remote.git");
  NodeFS.mkdirSync(cwd);
  const git = (...args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "agentPushHooksFork.test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* git("init", "--quiet", "--initial-branch=main");
  yield* git("init", "--quiet", "--bare", remote);
  yield* git("config", "user.name", "Test");
  yield* git("config", "user.email", "test@example.com");
  yield* git("config", "core.hooksPath", ".git/hooks");
  yield* git("remote", "add", "origin", remote);
  yield* git("commit", "--quiet", "--allow-empty", "-m", "Start");
  yield* git("push", "--quiet", "--set-upstream", "origin", "main");
  yield* git("checkout", "--quiet", "-b", "topic");
  yield* git("commit", "--quiet", "--allow-empty", "-m", "Change");
  NodeFS.mkdirSync(NodePath.join(cwd, ".git", "hooks"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(cwd, ".git", "hooks", "pre-push"), HOOK, { mode: 0o755 });
  const hookChildScore = () =>
    Number(NodeFS.readFileSync(NodePath.join(cwd, ".git", "hook-child-score"), "utf8"));
  return { cwd, hookChildScore, pushedTopic: git("ls-remote", "origin", "refs/heads/topic") };
});

const callCreate = Effect.fnUntraced(function* (cwd: string) {
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const project: OrchestrationProjectShell = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: cwd,
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: null,
    createdAt: AT,
    updatedAt: AT,
  };
  const thread = v2PullRequestThread({
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: CODEX, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "topic",
    worktreePath: null,
    pullRequests: [],
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: AT,
  });
  const layerCaller = Layer.mergeAll(
    AgentPullRequestEnds.layer,
    Layer.succeed(ProjectService.ProjectService, {
      ...projects,
      getShell: () => Effect.succeedSome(project),
      listShells: () => Effect.succeed([project]),
    }),
    pullRequestServiceTestLayer({ addressedProject: () => Effect.succeed(project) }),
    Layer.succeed(Orchestrator.OrchestratorV2, {
      ...orchestrator,
      getThreadShell: () => Effect.succeed(thread),
    }),
    Layer.succeed(ThreadManagement.ThreadManagementService, {
      ...threads,
      getThreadShell: () =>
        Effect.succeed({ ...thread, activeRunId: RunId.make("run-1"), status: "running" as const }),
    }),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerCaller),
      ),
    ),
  );
  return yield* toolkit
    .handle("pull_request_create", { title: "Change", body: "Body", head: "topic", base: "main" })
    .pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provide(layerCaller),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment-1"),
        requestNamespace: "session-1",
        thread: {
          threadId: THREAD_ID,
          providerSessionId: "session-1",
          providerInstanceId: CODEX,
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>(["pull-requests"]),
        issuedAt: 1,
      }),
    );
});

/** The server's own environment, without the marks of an agent that may be running this test. */
const asServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { T3CODE_THREAD_ID: _thread, T3_AGENT: _agent, ...env } = yield* HostProcess.Environment;
    return yield* Effect.provideService(effect, HostProcess.Environment, env);
  });

it.layer(layerSupport)("a pre-push hook that refuses agents", (it) => {
  describe("in a full access thread", () => {
    it.effect("stops pull_request_create and tells the agent why, but not a person's push", () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const { cwd, hookChildScore, pushedTopic } = yield* makeRepository;

        const refused = yield* callCreate(cwd).pipe(Effect.flip);
        expect(yield* pushedTopic).toBe("");
        expect(refused.message).toContain("agents may not push this: thread=thread-1 agent=1");

        // The hook can take gigabytes: the OOM killer must prefer it over the protected server.
        if (platform === "linux") {
          expect(hookChildScore()).toBeGreaterThanOrEqual(AGENT_OOM_SCORE_ADJ);
        }

        const manager = yield* GitManager.GitManager;
        yield* manager.runStackedAction({
          actionId: "push-1",
          cwd,
          action: "push",
          threadId: THREAD_ID,
        });
        expect(yield* pushedTopic).not.toBe("");
        if (platform === "linux") {
          expect(hookChildScore()).toBe(
            Number(NodeFS.readFileSync("/proc/self/oom_score_adj", "utf8")),
          );
        }
      }).pipe(asServer, Effect.scoped),
    );
  });
});
