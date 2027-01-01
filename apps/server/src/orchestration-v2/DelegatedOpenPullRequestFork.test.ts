import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";

import type * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-12-25T05:00:00.000Z");

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function delegatedShell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  const id = overrides.id ?? ThreadId.make("thread:delegated-task:example");
  const parentId = ThreadId.make("thread:parent");
  return {
    id,
    projectId: ProjectId.make("project-1"),
    title: "Delegated thread",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-6",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: parentId,
      parentThreadId: parentId,
      relationshipToParent: "subagent",
    },
    forkedFrom: null,
    createdBy: "agent",
    creationSource: "mcp",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: "feat/delegated",
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: null,
    createdAt: at(-60_000),
    updatedAt: at(-10_000),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function makePullRequestLink(input: {
  readonly number?: number;
  readonly source: ThreadPullRequestLink["source"];
  readonly state: "open" | "merged" | "closed" | null;
  readonly reviewTarget?: boolean;
}): ThreadPullRequestLink {
  const number = input.number ?? 42;
  const iso = DateTime.formatIso(at(-30_000));
  return {
    host: "github.com",
    repository: "owner/repo",
    number,
    url: `https://github.com/owner/repo/pull/${number}`,
    source: input.source,
    ...(input.reviewTarget === undefined ? {} : { reviewTarget: input.reviewTarget }),
    linkedAt: iso,
    snapshot:
      input.state === null
        ? null
        : {
            state: input.state,
            title: `PR #${number}`,
            headBranch: "feat/delegated",
            baseBranch: "main",
            isDraft: false,
            updatedAt: iso,
            syncedAt: iso,
            ...(input.state === "merged" ? { mergedAt: iso } : {}),
            ...(input.state === "closed" ? { closedAt: iso } : {}),
          },
    stack: null,
  };
}

describe("delegated thread auto-settlement with open pull requests", () => {
  it("blocks auto-settlement when a local delegated thread has an open created PR (unwatched)", () => {
    const thread = delegatedShell({
      pullRequests: [makePullRequestLink({ source: "created", state: "open" })],
    });
    expect(ThreadSettlementService.isAutoSettlementCandidate(thread, NOW_MS)).toBe(false);
  });

  it("blocks auto-settlement when a remote delegatedFrom thread has an open created PR (unwatched)", () => {
    const id = ThreadId.make("mcp:launch:remote-delegated");
    const thread = delegatedShell({
      id,
      lineage: {
        rootThreadId: id,
        parentThreadId: null,
        relationshipToParent: null,
      },
      delegatedFrom: {
        environmentId: EnvironmentId.make("env:origin"),
        threadId: ThreadId.make("mcp:launch:orchestrator"),
        title: "orchestrator",
      },
      pullRequests: [makePullRequestLink({ source: "created", state: "open" })],
    });
    expect(ThreadSettlementService.isAutoSettlementCandidate(thread, NOW_MS)).toBe(false);
  });

  it("blocks auto-settlement for an open manual, reviewTarget, or unsynced created PR", () => {
    const manual = delegatedShell({
      pullRequests: [makePullRequestLink({ source: "manual", state: "open" })],
    });
    const review = delegatedShell({
      pullRequests: [makePullRequestLink({ source: "agent", state: "open", reviewTarget: true })],
    });
    const unsynced = delegatedShell({
      pullRequests: [makePullRequestLink({ source: "created", state: null })],
    });
    expect(ThreadSettlementService.isAutoSettlementCandidate(manual, NOW_MS)).toBe(false);
    expect(ThreadSettlementService.isAutoSettlementCandidate(review, NOW_MS)).toBe(false);
    expect(ThreadSettlementService.isAutoSettlementCandidate(unsynced, NOW_MS)).toBe(false);
  });

  it("still settles when open PRs are only read/background (source: agent or stack)", () => {
    const backgroundRead = delegatedShell({
      pullRequests: [
        makePullRequestLink({ number: 10, source: "agent", state: "open" }),
        makePullRequestLink({ number: 11, source: "stack", state: "open" }),
        makePullRequestLink({ number: 12, source: "stack-dismissed", state: "open" }),
      ],
    });
    expect(ThreadSettlementService.isAutoSettlementCandidate(backgroundRead, NOW_MS)).toBe(true);
  });

  it("still settles once the delegated thread's own PRs are merged or closed", () => {
    const finished = delegatedShell({
      pullRequests: [
        makePullRequestLink({ number: 20, source: "created", state: "merged" }),
        makePullRequestLink({ number: 21, source: "manual", state: "closed" }),
      ],
    });
    expect(ThreadSettlementService.isAutoSettlementCandidate(finished, NOW_MS)).toBe(true);
  });
});
