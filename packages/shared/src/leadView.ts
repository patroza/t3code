/**
 * Fork: a lead's thread without the content of the rows its user does not see. Every row keeps its
 * place, state and times, because "working", Stop and the queue are read from them; only bodies go.
 * The clients hide the same rows (client-runtime state/leadThreads.ts), so both must agree on what
 * shows: a row that can show is never touched here.
 */
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import {
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "./toolOutput.ts";

type ToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

/** The tools whose result a lead's user sees. The clients' filter asks the same. */
export const leadToolShows = (item: ToolItem): "sent" | "addressed" | null => {
  if (item.status !== "completed") return null;
  if (sentMessageFromToolItem(item) !== undefined) return "sent";
  return htmlRenderFromToolItem(item) !== undefined ||
    homeWidgetIdFromToolItem(item) !== undefined ||
    mcpAppFromToolItem(item) !== undefined
    ? "addressed"
    : null;
};

/** Marks a copy as this view, in the log id that travels with its cursor. */
const VIEW_PREFIX = "lead:";
export const leadViewLogId = (eventLogId: string): string => `${VIEW_PREFIX}${eventLogId}`;
export const isLeadViewLogId = (eventLogId: string | undefined): boolean =>
  eventLogId?.startsWith(VIEW_PREFIX) === true;
export const withoutLeadView = <Id extends string | undefined>(eventLogId: Id): Id | string =>
  eventLogId?.startsWith(VIEW_PREFIX) ? eventLogId.slice(VIEW_PREFIX.length) : eventLogId;

export function leadViewItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  // Work that still runs can outlive its turn, and is then named by what it was asked.
  const active = isOrchestrationV2WorkActive(item.status);
  switch (item.type) {
    case "reasoning":
      return item.text === "" ? item : { ...item, text: "", textOmitted: true };
    case "command_execution": {
      const { output: _output, ...rest } = item;
      return { ...rest, ...(active ? {} : { input: "" }), outputOmitted: true };
    }
    case "dynamic_tool": {
      if (leadToolShows(item) !== null) return item;
      const { output: _output, ...rest } = item;
      return { ...rest, ...(active ? {} : { input: null }), outputOmitted: true };
    }
    case "file_change": {
      const { diffStr: _d, oldStr: _o, newStr: _n, changes: _c, ...rest } = item;
      return rest;
    }
    case "file_search":
    case "web_search": {
      const { results: _results, ...rest } = item;
      return rest;
    }
    case "notification": {
      const { detail: _detail, ...rest } = item;
      return rest;
    }
    default:
      return item;
  }
}

const watched = (links: ReadonlyArray<ThreadPullRequestLink>) =>
  links.filter((link) => link.watch !== undefined);

/** The list row holds every pull request; the open thread itself only needs the watched ones. */
function leadViewThread<Thread extends OrchestrationV2ThreadProjection["thread"]>(
  thread: Thread,
): Thread {
  return thread.pullRequests === undefined
    ? thread
    : { ...thread, pullRequests: watched(thread.pullRequests) };
}

function leadViewEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent {
  if (event.type === "turn-item.updated") {
    return { ...event, payload: leadViewItem(event.payload) };
  }
  return event.type.startsWith("thread.") && "pullRequests" in event.payload
    ? ({
        ...event,
        payload: leadViewThread(event.payload as OrchestrationV2ThreadProjection["thread"]),
      } as OrchestrationV2DomainEvent)
    : event;
}

export function leadViewProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  // A row and its item stay one object, which the wire encoding relies on.
  const items = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  const once = (item: OrchestrationV2TurnItem) => {
    const known = items.get(item);
    if (known !== undefined) return known;
    const next = leadViewItem(item);
    items.set(item, next);
    return next;
  };
  return {
    ...projection,
    thread: leadViewThread(projection.thread),
    turnItems: projection.turnItems.map(once),
    visibleTurnItems: projection.visibleTurnItems.map((row) => ({ ...row, item: once(row.item) })),
  };
}

export const leadViewStreamItem = (
  item: OrchestrationV2ThreadStreamItem,
): OrchestrationV2ThreadStreamItem =>
  item.kind === "event"
    ? { ...item, event: leadViewEvent(item.event) }
    : item.kind === "snapshot"
      ? { ...item, projection: leadViewProjection(item.projection) }
      : item;
