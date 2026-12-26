import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type {
  IntegrationThreadShellView as OrchestrationThreadShell,
  IntegrationThreadView as OrchestrationThread,
} from "@t3tools/shared/integrationThreadView";
import { DISCORD_LINK_REQUEST_MARKER } from "@t3tools/shared/providerModelSelection";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

export const MAX_LINK_CHECK_RETRIES = 3;
const DEFAULT_POLL_INTERVAL: Duration.Input = "2 seconds";
const DEFAULT_FETCH_CONCURRENCY = 4;

export type GitHubDiscordLinkShellSnapshot = Pick<OrchestrationV2ShellSnapshot, "projects"> & {
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
};

export interface GitHubDiscordLinkWatcherState {
  readonly checkedRevisionByThreadId: Map<string, string>;
  readonly completedThreadIds: Set<string>;
  readonly linkingThreadIds: Set<string>;
  readonly failedAttemptsByThreadId: Map<
    string,
    { readonly revision: string; readonly count: number }
  >;
  lastShell: unknown;
}

export interface GitHubDiscordLinkWatcherDeps<R = never, E1 = never, E2 = never> {
  readonly getShell: () => Effect.Effect<GitHubDiscordLinkShellSnapshot | null>;
  readonly fetchThreadDetail: (
    threadId: ThreadId,
  ) => Effect.Effect<{ readonly thread: OrchestrationThread } | null, E1, R>;
  readonly linkThread: (input: {
    readonly target: OrchestrationThreadShell;
    readonly shell: GitHubDiscordLinkShellSnapshot;
  }) => Effect.Effect<"linked" | "skipped", E2, R>;
  readonly concurrency?: number;
}

export function createGitHubDiscordLinkWatcherState(): GitHubDiscordLinkWatcherState {
  return {
    checkedRevisionByThreadId: new Map(),
    completedThreadIds: new Set(),
    linkingThreadIds: new Set(),
    failedAttemptsByThreadId: new Map(),
    lastShell: null,
  };
}

export function isGitHubDiscordLinkCandidate(
  thread: Pick<
    OrchestrationThreadShell,
    "archivedAt" | "deletedAt" | "originSource" | "participantSummaries" | "title"
  >,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.originSource?.channel === "github") return true;
  if (
    thread.participantSummaries?.some(
      (participant) =>
        participant.firstChannel === "github" || participant.channels?.includes("github") === true,
    ) === true
  ) {
    return true;
  }
  return thread.title.startsWith("PR #");
}

export function gitHubDiscordLinkCandidateRevision(
  thread: Pick<OrchestrationThreadShell, "latestTurn" | "updatedAt">,
): string {
  return thread.latestTurn !== null
    ? `${thread.latestTurn.turnId}:${thread.latestTurn.requestedAt}`
    : thread.updatedAt;
}

export function hasDiscordLinkRequestMarker(
  detail: Pick<OrchestrationThread, "messages">,
): boolean {
  return detail.messages.some(
    (message) => message.role === "user" && message.text.includes(DISCORD_LINK_REQUEST_MARKER),
  );
}

export function pruneGitHubDiscordLinkWatcherState(
  state: GitHubDiscordLinkWatcherState,
  liveThreadIds: ReadonlySet<string>,
): void {
  for (const threadId of state.checkedRevisionByThreadId.keys()) {
    if (!liveThreadIds.has(threadId)) state.checkedRevisionByThreadId.delete(threadId);
  }
  for (const threadId of state.completedThreadIds) {
    if (!liveThreadIds.has(threadId)) state.completedThreadIds.delete(threadId);
  }
  for (const threadId of state.failedAttemptsByThreadId.keys()) {
    if (!liveThreadIds.has(threadId)) state.failedAttemptsByThreadId.delete(threadId);
  }
}

function recordAttemptFailure(
  state: GitHubDiscordLinkWatcherState,
  threadId: string,
  revision: string,
): boolean {
  const prior = state.failedAttemptsByThreadId.get(threadId);
  const count = prior !== undefined && prior.revision === revision ? prior.count + 1 : 1;
  state.failedAttemptsByThreadId.set(threadId, { revision, count });
  return count < MAX_LINK_CHECK_RETRIES;
}

export const syncGitHubDiscordLinkRequestsOnce = Effect.fn("GitHubDiscordLinkWatcher.syncOnce")(
  function* <R = never, E1 = never, E2 = never>(
    state: GitHubDiscordLinkWatcherState,
    deps: GitHubDiscordLinkWatcherDeps<R, E1, E2>,
  ) {
    const shell = yield* deps.getShell();
    if (shell === null || shell === state.lastShell) {
      return { checked: 0, linked: 0, retryableFailures: 0 };
    }
    state.lastShell = shell;

    const liveIds = new Set<string>();
    const candidates: Array<{
      readonly thread: OrchestrationThreadShell;
      readonly revision: string;
    }> = [];
    for (const thread of shell.threads) {
      const threadId = String(thread.id);
      liveIds.add(threadId);
      if (!isGitHubDiscordLinkCandidate(thread)) continue;
      if (state.completedThreadIds.has(threadId) || state.linkingThreadIds.has(threadId)) {
        continue;
      }
      const revision = gitHubDiscordLinkCandidateRevision(thread);
      if (state.checkedRevisionByThreadId.get(threadId) === revision) continue;
      const failed = state.failedAttemptsByThreadId.get(threadId);
      if (
        failed !== undefined &&
        failed.revision === revision &&
        failed.count >= MAX_LINK_CHECK_RETRIES
      ) {
        continue;
      }
      candidates.push({ thread, revision });
    }
    pruneGitHubDiscordLinkWatcherState(state, liveIds);

    let checked = 0;
    let linked = 0;
    let retryableFailures = 0;

    yield* Effect.forEach(
      candidates,
      Effect.fnUntraced(function* ({ thread, revision }) {
        const threadId = String(thread.id);
        const fetched = yield* deps.fetchThreadDetail(thread.id).pipe(Effect.result);
        if (Result.isFailure(fetched)) {
          yield* Effect.logWarning("Discord link request detail fetch failed", {
            t3ThreadId: thread.id,
            cause: fetched.failure,
          });
          if (recordAttemptFailure(state, threadId, revision)) retryableFailures += 1;
          return;
        }
        if (fetched.success === null) {
          if (recordAttemptFailure(state, threadId, revision)) retryableFailures += 1;
          return;
        }
        checked += 1;
        const markerPresent = hasDiscordLinkRequestMarker(fetched.success.thread);
        if (!markerPresent) {
          state.failedAttemptsByThreadId.delete(threadId);
          state.checkedRevisionByThreadId.set(threadId, revision);
          return;
        }

        state.linkingThreadIds.add(threadId);
        const linkOutcome = yield* deps.linkThread({ target: thread, shell }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              state.linkingThreadIds.delete(threadId);
            }),
          ),
          Effect.result,
        );
        if (Result.isFailure(linkOutcome)) {
          yield* Effect.logError("Discord link request watcher failed", {
            t3ThreadId: thread.id,
            cause: linkOutcome.failure,
          });
          if (recordAttemptFailure(state, threadId, revision)) retryableFailures += 1;
          return;
        }
        state.failedAttemptsByThreadId.delete(threadId);
        state.checkedRevisionByThreadId.set(threadId, revision);
        if (linkOutcome.success === "linked") {
          state.completedThreadIds.add(threadId);
          linked += 1;
        }
      }),
      { concurrency: deps.concurrency ?? DEFAULT_FETCH_CONCURRENCY },
    );

    if (retryableFailures > 0) {
      // Allow the next poll tick to retry transient errors even when shell stays unchanged.
      state.lastShell = null;
    }

    return { checked, linked, retryableFailures };
  },
);

export function runGitHubDiscordLinkWatcher<R = never, E1 = never, E2 = never>(
  deps: GitHubDiscordLinkWatcherDeps<R, E1, E2>,
  options?: { readonly pollInterval?: Duration.Input },
): Effect.Effect<never, never, R> {
  const state = createGitHubDiscordLinkWatcherState();
  const pollInterval = options?.pollInterval ?? DEFAULT_POLL_INTERVAL;
  return Effect.forever(
    syncGitHubDiscordLinkRequestsOnce(state, deps).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Discord link request watcher tick failed", { cause }),
      ),
      Effect.andThen(Effect.sleep(pollInterval)),
    ),
  );
}
