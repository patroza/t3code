import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "vite-plus/test";

import { leadChildState, leadChildThreads, leadTimelineEntries } from "./leadThreads.ts";
import { v2Now, v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const user = { kind: "message", message: { role: "user", createdBy: "user" } };
const wake = { kind: "message", message: { role: "user", createdBy: "agent" } };
const reply = { kind: "message", message: { role: "assistant" } };
const work = { kind: "work", entry: { itemType: "command_execution" } };
const question = { kind: "work", entry: { itemType: "user_input_request" } };
const failure = { kind: "work", entry: { itemType: "error" } };
const sent = { kind: "sent-message" };

it("shows a lead's messages, questions and errors, and hides its own work", () => {
  expect(
    leadTimelineEntries(
      [user, reply, work, sent, reply, wake, work, reply, question, failure],
      false,
    ),
  ).toEqual([user, sent, question, failure]);
});

it("falls back to the last reply when a finished turn sent the user nothing", () => {
  const last = { ...reply };
  expect(leadTimelineEntries([user, reply, work, last], false)).toEqual([user, last]);
  expect(leadTimelineEntries([user, reply, work, last], true)).toEqual([user]);
  expect(leadTimelineEntries([user, sent, wake, reply], false)).toEqual([user, sent]);
});

const child = (over: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make("child"),
  lineage: {
    rootThreadId: v2ThreadId,
    parentThreadId: v2ThreadId,
    relationshipToParent: "subagent",
  },
  ...over,
});

it("groups the lead's threads by what they need", () => {
  const running = { activeRunId: RunId.make("run"), latestRunId: RunId.make("run") };
  const asking = child({
    ...running,
    status: "waiting",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "user_input",
      createdAt: v2Now,
    },
  });
  expect(leadChildState(asking)).toBe("needs-you");
  expect(leadChildState(child({ ...running, status: "running" }))).toBe("working");
  expect(leadChildState(child({ status: "failed" }))).toBe("failed");
  expect(leadChildState(child({ status: "completed" }))).toBe("done");
  const native = child({ creationSource: "provider" });
  expect(leadChildThreads(v2ThreadId, [asking, native])).toEqual([asking]);
});
