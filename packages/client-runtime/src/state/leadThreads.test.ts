import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "vite-plus/test";

import {
  type LeadChild,
  leadChildState,
  leadChildThreads,
  leadQuestionPage,
  leadStatus,
  leadTimelineEntries,
  leadTurnItems,
} from "./leadThreads.ts";
import { v2MessageRow, v2Now, v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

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

it("filters a mobile feed's turn items by the same rules", () => {
  const row = (text: string, over: object): OrchestrationV2ProjectedTurnItem => {
    const base = v2MessageRow(text, 1);
    return { ...base, item: { ...base.item, ...over } } as OrchestrationV2ProjectedTurnItem;
  };
  const tool = (text: string, toolName: string, output: unknown) =>
    row(text, { type: "dynamic_tool", toolName, input: {}, output });
  const ask = v2MessageRow("ask", 1);
  const childDone = row("child done", { createdBy: "agent" });
  const answer = row("answer", { type: "assistant_message", streaming: false });
  const delegated = tool("delegated", "mcp__t3-code__delegate_task", { taskId: "task" });
  const message = tool("message", "mcp__t3-code__send_to_user", { sentMessage: "Started two" });

  expect(leadTurnItems([ask, delegated, message, answer, childDone], false)).toEqual([
    ask,
    message,
  ]);
  expect(leadTurnItems([ask, delegated, answer], true)).toEqual([ask]);
  expect(leadTurnItems([ask, delegated, answer], false)).toEqual([ask, answer]);
});

it("says what needs the user before what is at work", () => {
  const counts = { "needs-you": 0, working: 2, failed: 0, done: 1 };
  expect(leadStatus({ ...counts, "needs-you": 1 }, true).needsYou).toBe(true);
  expect(leadStatus(counts, true).needsYou).toBe(false);
});

it("pages the asked questions around, from the first when the selected one is gone", () => {
  const asks = (id: string) =>
    ({ title: id, question: { requestId: RuntimeRequestId.make(id) } }) as LeadChild;
  const quiet = { title: "quiet", question: null } as LeadChild;
  expect(leadQuestionPage([quiet], null)).toBeNull();
  expect(leadQuestionPage([asks("a"), quiet, asks("b"), asks("c")], "gone")).toMatchObject({
    child: { title: "a" },
    position: 1,
    count: 3,
    previousId: "c",
    nextId: "b",
  });
});
