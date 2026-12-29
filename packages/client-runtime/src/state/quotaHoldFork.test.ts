import {
  IsoDateTime,
  MessageId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2QuotaHold } from "@t3tools/contracts/quotaHoldFork";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadStructure } from "./models.ts";
import { formatQuotaHoldTime, quotaHoldStarting } from "./quotaHoldFork.ts";
import { deriveThreadActivityRun } from "./threadExecution.ts";

function makeProjection(input: {
  readonly status: "starting" | "running" | "cancelled";
  readonly quotaHold?: OrchestrationV2QuotaHold;
  readonly sessionStatus?: "starting" | "ready" | "stopped";
}): ThreadStructure {
  const now = DateTime.makeUnsafe("2026-12-29T03:24:00.000Z");
  const threadId = ThreadId.make("thread:child");
  const instanceId = ProviderInstanceId.make("antigravity-alpha");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project:1"),
      title: "Delegated task",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gemini-4-neon" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: ThreadId.make("thread:parent"),
        rootThreadId: ThreadId.make("thread:parent"),
        depth: 1,
      },
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as ThreadStructure["thread"],
    runs: [
      {
        id: RunId.make("run:1"),
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gemini-4-neon" },
        providerThreadId: null,
        userMessageId: MessageId.make("msg:1"),
        rootNodeId: null,
        activeAttemptId: RunAttemptId.make("attempt:1"),
        status: input.status,
        requestedAt: now,
        startedAt: input.status === "running" ? now : null,
        completedAt: input.status === "cancelled" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
        ...(input.quotaHold === undefined ? {} : { quotaHold: input.quotaHold }),
      } as ThreadStructure["runs"][number],
    ],
    providerSessions:
      input.sessionStatus === undefined
        ? []
        : [
            {
              id: "session:1",
              providerInstanceId: instanceId,
              driver: ProviderDriverKind.make("antigravity"),
              status: input.sessionStatus,
            } as unknown as ThreadStructure["providerSessions"][number],
          ],
    providerThreads: [],
    providerTurns: [],
    messages: [],
    turnItems: [],
    nodes: [],
    subagents: [],
    runtimeRequests: [],
  } as unknown as ThreadStructure;
}

describe("quotaHoldFork", () => {
  it("formats same-day, upcoming-week, and distant reset times in local time", () => {
    const now = Date.parse("2026-12-29T03:24:00.000Z");
    expect(formatQuotaHoldTime("2026-12-29T04:16:00.000Z", now, "de-DE", "UTC")).toBe("04:16");
    expect(formatQuotaHoldTime("2026-12-31T04:16:00.000Z", now, "en-US", "UTC")).toContain("Thu");
    expect(formatQuotaHoldTime("2027-01-10T04:16:00.000Z", now, "en-US", "UTC")).toContain(
      "Jan 10",
    );
  });

  it("shows waiting label with account and refill time while starting, and clears when running or cancelled", () => {
    const hold: OrchestrationV2QuotaHold = {
      account: TrimmedNonEmptyString.make("Account Alpha"),
      resetAt: IsoDateTime.make("2026-12-29T04:16:00.000Z"),
    };
    const providers = [
      {
        instanceId: ProviderInstanceId.make("antigravity-alpha"),
        driver: ProviderDriverKind.make("antigravity"),
        displayName: "Account Alpha",
      },
    ];

    const starting = deriveThreadActivityRun(
      makeProjection({ status: "starting", quotaHold: hold, sessionStatus: "ready" }),
      providers,
    );
    expect(starting?.providerStartingLabel).toMatch(
      /^Free again at .+, waiting for Account Alpha$/,
    );
    expect(starting?.providerStarting?.driver).toBe("antigravity");

    // Unknown reset time
    const unknown = deriveThreadActivityRun(
      makeProjection({
        status: "starting",
        quotaHold: { account: TrimmedNonEmptyString.make("Account Alpha"), resetAt: null },
      }),
      providers,
    );
    expect(unknown?.providerStartingLabel).toBe("Reset time unknown, waiting for Account Alpha");

    // Normal start without hold -> normal Starting label
    const normal = deriveThreadActivityRun(makeProjection({ status: "starting" }), providers);
    expect(normal?.providerStartingLabel).toBe("Starting Account Alpha");

    // Running or cancelled -> quotaHoldStarting returns undefined
    const running = makeProjection({ status: "running", quotaHold: hold, sessionStatus: "ready" });
    expect(
      quotaHoldStarting(running.runs[0]!, running.providerSessions[0], providers),
    ).toBeUndefined();
    const cancelled = makeProjection({ status: "cancelled", quotaHold: hold });
    expect(quotaHoldStarting(cancelled.runs[0]!, undefined, providers)).toBeUndefined();
  });
});
