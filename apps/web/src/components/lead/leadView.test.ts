import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { leadTimelineEntries, leadTurnItems } from "@t3tools/client-runtime/state/lead-threads";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { leadViewProjection, leadViewStreamItem } from "@t3tools/shared/leadView";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 26) + minute * 60_000);
const threadId = "lead";

/** What each client shows of a lead, as today: the web's timeline and the mobile feeds. */
export const shownOf = (projection: OrchestrationV2ThreadProjection, isWorking: boolean) => {
  const view = { isWorking, leadSince: DateTime.toEpochMillis(at(40)) };
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: projection.visibleTurnItems,
    optimisticMessages: [],
    attempts: projection.attempts,
    nodes: projection.nodes,
    plans: projection.plans,
  });
  return {
    web: leadTimelineEntries(entries, view),
    mobile: leadTurnItems(projection.visibleTurnItems, view),
  };
};

const EMPTY = {
  thread: { id: threadId, tags: ["fork:lead"], lineage: {}, pullRequests: [] },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: at(0),
} as unknown as OrchestrationV2ThreadProjection;

/** Turns as the shop lead has them: mostly woken by its threads, sometimes asked by the user. */
function leadEvents(): ReadonlyArray<OrchestrationV2DomainEvent> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  let minute = 0;
  let ordinal = 0;
  const item = (run: number, type: string, over: object, status = "completed") => {
    minute += 1;
    ordinal += 1;
    const base = {
      id: `item-${ordinal}`,
      threadId,
      runId: `run-${run}`,
      nodeId: `node-${ordinal}`,
      providerThreadId: null,
      providerTurnId: "turn",
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      title: null,
      startedAt: at(minute),
      type,
      ...over,
    };
    const steps = status === "completed" ? ["running", "completed"] : [status];
    for (const step of steps) {
      const done = step !== "running";
      events.push({
        id: `event-${events.length}`,
        type: "turn-item.updated",
        threadId,
        occurredAt: at(minute),
        payload: {
          ...base,
          status: step,
          completedAt: done ? at(minute) : null,
          updatedAt: at(minute),
        },
      } as unknown as OrchestrationV2DomainEvent);
    }
  };
  const tool = (run: number, toolName: string, output: object, status?: string) =>
    item(run, "dynamic_tool", { toolName, input: { some: "input" }, output }, status);
  for (let run = 1; run <= 60; run += 1) {
    const asked = run % 7 === 1;
    item(run, "user_message", {
      messageId: `ask-${run}`,
      text: asked ? `question ${run}` : "a thread finished",
      createdBy: asked ? "user" : "agent",
      creationSource: asked ? "web" : "mcp",
      inputIntent: "turn_start",
      attachments: [],
    });
    item(run, "reasoning", { text: "thinking about it", streaming: false });
    item(run, "command_execution", { input: "git status", output: "lots of text" });
    item(run, "notification", {
      source: { kind: "command" },
      outcome: "completed",
      summary: "x",
      detail: "y",
    });
    item(run, "file_change", { fileName: "a.ts", diffStr: "+1", oldStr: "a", newStr: "b" });
    tool(run, "mcp__t3-code__t3_thread_read", { text: "sentMessage quoted by another tool" });
    if (run % 3 === 0) tool(run, "mcp__t3-code__send_to_user", { sentMessage: `update ${run}` });
    if (run % 10 === 0) tool(run, "mcp__t3-code__send_to_user", {}, "failed");
    if (run % 11 === 0) {
      item(run, "error", { failure: { class: "unknown", message: "it broke" } }, "failed");
    }
    if (run % 13 === 0)
      item(run, "proposed_plan", { planId: `p${run}`, markdown: "# Plan", streaming: false });
    if (run % 17 === 0) {
      item(run, "user_input_request", { requestId: `r${run}`, questions: [] }, "waiting");
    }
    // A command that outlives its turn.
    if (run % 19 === 0) item(run, "command_execution", { input: "sleep 100" }, "running");
    item(run, "assistant_message", {
      messageId: `reply-${run}`,
      text: run % 5 === 0 ? "·" : `note ${run}`,
      streaming: false,
      attachments: [],
    });
  }
  return events;
}

const small = (event: OrchestrationV2DomainEvent, sequence: number) =>
  (
    leadViewStreamItem({ kind: "event", sequence, event }) as Extract<
      OrchestrationV2ThreadStreamItem,
      { readonly kind: "event" }
    >
  ).event;

const outline = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.map(({ id, type, status, runId, ordinal }) => [id, type, status, runId, ordinal]);

it("shows the same of a lead without the content of its hidden rows, at every moment", () => {
  let whole = EMPTY;
  let slim = leadViewProjection(EMPTY);
  let shown = 0;
  leadEvents().forEach((event, index) => {
    whole = applyOrchestrationV2ProjectionEvent(whole, event)!;
    slim = applyOrchestrationV2ProjectionEvent(slim, small(event, index + 1))!;
    if (index % 5 !== 0 && index < 1_000) return;
    for (const isWorking of [true, false]) {
      const today = shownOf(whole, isWorking);
      expect(shownOf(slim, isWorking)).toEqual(today);
      // A snapshot taken now shows what the updates led to.
      expect(shownOf(leadViewProjection(whole), isWorking)).toEqual(today);
      shown = today.web.length;
      expect(today.mobile.length).toBeGreaterThan(0);
    }
  });
  expect(shown).toBeGreaterThan(20);
  // Every row keeps its place and state, which "working", Stop and the queue are read from.
  expect(outline(slim.turnItems)).toEqual(outline(whole.turnItems));
  expect(JSON.stringify(slim)).not.toMatch(/lots of text|thinking about it|quoted by another/);
});
