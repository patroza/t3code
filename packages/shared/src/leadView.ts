/**
 * Fork: a lead's thread without the content of the rows its user does not see. Every row keeps its
 * place, state and times, because "working", Stop and the queue are read from them; only bodies go.
 * The clients hide the same rows (client-runtime state/leadThreads.ts), so both must agree on what
 * shows: a row that can show is never touched here.
 */
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "./toolOutput.ts";
import {
  isCheckInTask,
  LEAD_FRESH_MESSAGE_PREFIX,
  LEAD_NOTE_MESSAGE_PREFIX,
} from "./leadThreads.ts";
import { isSnoozeTellMessageId } from "./questionSnooze.ts";
import { isQuestionAnswerMessageId } from "./userCards.ts";

type ToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

/** The tools whose result a lead's user sees. The clients' filter asks the same. */
const leadToolShows = (item: ToolItem): "sent" | "addressed" | null => {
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

function leadViewItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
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

export interface LeadView {
  readonly isWorking: boolean;
  /** When the thread became a lead, in epoch milliseconds. Null when the server does not say. */
  readonly leadSince: number | null;
}

export type LeadRowKind = "user" | "reply" | "sent" | "addressed" | "notice" | "hidden";

const ADDRESSED_ITEM_TYPES: ReadonlySet<string> = new Set([
  "proposed_plan",
  "user_input_request",
  "secret_request",
  "feedback_request",
  "handoff_request",
  "link_request",
]);

/** Agents end a turn that has nothing to say with a lone mark, such as "·". */
export const leadReplyKind = (text: string | undefined): LeadRowKind =>
  text === undefined || /[\p{L}\p{N}]/u.test(text) ? "reply" : "hidden";

/** A check-in carries the user's name too, but T3 Code sent it. A snooze notice stays visible. */
export const leadFromUserKind = (message: {
  readonly id?: string | undefined;
  readonly messageId?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
}): LeadRowKind =>
  isSnoozeTellMessageId(message.messageId ?? message.id)
    ? "notice"
    : (message.createdBy === undefined || message.createdBy === "user") &&
        !isCheckInTask(message.scheduledTaskId)
      ? "user"
      : "hidden";

export const leadItemTypeKind = (type: string | undefined): LeadRowKind =>
  type === "error"
    ? "notice"
    : type !== undefined && ADDRESSED_ITEM_TYPES.has(type)
      ? "addressed"
      : "hidden";

/**
 * A lead's rows without its own work. A turn that answers the user with a normal reply only still
 * shows it, and so does every turn from before it was a lead. The time tells those apart, as the
 * loaded part can lack every message; without it, the first `send_to_user` is the best guess.
 */
export function filterLeadRows<Row>(
  rows: ReadonlyArray<Row>,
  view: LeadView,
  kindOf: (row: Row) => LeadRowKind,
  runOf: (row: Row) => string | null | undefined,
  atOf: (row: Row) => number,
): ReadonlyArray<Row> {
  const shown: Array<Row> = [];
  let spokeAsLead = false;
  let asked: { readonly run: string | null | undefined } | null = null;
  let lastReply: { readonly row: Row } | null = null;
  const isLeadBy = (row: Row) =>
    view.leadSince === null ? spokeAsLead : atOf(row) >= view.leadSince;
  const settleReply = () => {
    if (lastReply === null) return;
    const { row } = lastReply;
    // The note of a later turn does not answer a turn that ended without a word.
    const answers = asked !== null && (asked.run == null || asked.run === runOf(row));
    if (answers || !isLeadBy(row)) shown.push(row);
    asked = null;
    lastReply = null;
  };
  const settleEarlierRun = (row: Row) => {
    if (lastReply !== null && runOf(lastReply.row) !== runOf(row)) settleReply();
  };
  for (const row of rows) {
    const kind = kindOf(row);
    if (kind === "reply") {
      settleEarlierRun(row);
      lastReply = { row };
    } else if (kind === "user") {
      settleReply();
      shown.push(row);
      asked = { run: runOf(row) };
    } else if (kind === "notice") {
      shown.push(row);
    } else if (kind === "sent" || kind === "addressed") {
      settleEarlierRun(row);
      if (kind === "sent") spokeAsLead = true;
      if (isLeadBy(row)) lastReply = null;
      else settleReply();
      shown.push(row);
      asked = null;
    }
  }
  if (!view.isWorking) settleReply();
  return shown;
}

export const filterLeadTurnItems = <Row extends Pick<OrchestrationV2ProjectedTurnItem, "item">>(
  rows: ReadonlyArray<Row>,
  view: LeadView,
): ReadonlyArray<Row> =>
  filterLeadRows(
    rows,
    view,
    ({ item }) => {
      if (item.type === "assistant_message") return leadReplyKind(item.text);
      if (item.type === "user_message") return leadFromUserKind(item);
      if (item.type !== "dynamic_tool") return leadItemTypeKind(item.type);
      return leadToolShows(item) ?? "hidden";
    },
    ({ item }) => item.runId,
    ({ item }) => DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
  );

type ItemRow = Pick<OrchestrationV2ProjectedTurnItem, "item">;

export const askedByRequestId =
  (requestId: string) =>
  (row: ItemRow): boolean =>
    "requestId" in row.item && row.item.requestId === requestId;

const rowStartedAt = ({ item }: ItemRow): number =>
  DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);

/** Finds the question's row by requestId, or every row up to askedAt when it is not loaded. */
export function rowsBeforeQuestion<Row extends ItemRow>(
  rows: ReadonlyArray<Row>,
  requestId: string | null,
  askedAt: number | null,
): { readonly askedIndex: number; readonly before: ReadonlyArray<Row> } {
  const askedIndex = requestId === null ? -1 : rows.findIndex(askedByRequestId(requestId));
  if (askedIndex !== -1) return { askedIndex, before: rows.slice(0, askedIndex) };
  const cutoff = askedAt ?? Number.POSITIVE_INFINITY;
  return {
    askedIndex: -1,
    before: rows.filter((row) => rowStartedAt(row) <= cutoff),
  };
}

export interface WatchTextBlock {
  readonly kind: "text" | "code";
  readonly text: string;
  readonly language?: string;
}

export interface WatchFormattedContent {
  readonly text: string;
  readonly blocks: ReadonlyArray<WatchTextBlock>;
  readonly imageCount: number;
}

const FENCED_CODE_BLOCK = /^[ \t]*(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(([^)]*)\)/g;
const MARKDOWN_LINK = /\[([^\]]*)\]\(([^)]+)\)/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const BOLD_STARS = /\*\*([^\n*]+?)\*\*/g;
const BOLD_UNDERSCORES = /(^|[^\w])__(?=\S)([^_\n]*\s[^_\n]*\S)__(?=[^\w]|$)/g;

function formatProseForWatch(markdown: string): {
  readonly text: string;
  readonly imageCount: number;
} {
  let imageCount = 0;
  // Protect inline code spans so identifiers like `mcp__t3-code__send_to_user` or `__init__`
  // and markdown punctuation inside backticks are never altered.
  const codeSpans: Array<string> = [];
  const protectedCode = markdown.replace(INLINE_CODE, (_match, code: string) => {
    const slot = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(code);
    return slot;
  });
  const withImages = protectedCode.replace(MARKDOWN_IMAGE, (_match, alt: string) => {
    imageCount += 1;
    const label = alt.trim();
    return label === "" ? "" : `[${label}]`;
  });
  const withLinks = withImages.replace(
    MARKDOWN_LINK,
    (_match, rawLabel: string, rawUrl: string) => {
      const label = rawLabel.trim();
      const url = rawUrl.trim();
      if (label === "" || label === url) return url;
      return `${label} (${url})`;
    },
  );
  const cleaned = withLinks
    .replace(/^[ \t]*(?:#{1,6}|>)[ \t]+/gm, "")
    .replace(/^[ \t]*[-*][ \t]+/gm, "• ")
    .replace(BOLD_STARS, "$1")
    .replace(BOLD_UNDERSCORES, "$1$2")
    .replace(/\u0000CODE(\d+)\u0000/g, (_match, index: string) => codeSpans[Number(index)] ?? "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: cleaned, imageCount };
}

/**
 * Lossless Markdown-to-watch formatting: preserves full prose, code blocks as dedicated blocks,
 * links as readable "label (url)" text, and counts embedded images. Never truncates.
 */
export function watchFormattedContent(markdown: string): WatchFormattedContent {
  const blocks: Array<WatchTextBlock> = [];
  let imageCount = 0;
  let cursor = 0;
  FENCED_CODE_BLOCK.lastIndex = 0;
  for (
    let match = FENCED_CODE_BLOCK.exec(markdown);
    match !== null;
    match = FENCED_CODE_BLOCK.exec(markdown)
  ) {
    const before = markdown.slice(cursor, match.index);
    if (before.trim() !== "") {
      const prose = formatProseForWatch(before);
      imageCount += prose.imageCount;
      if (prose.text !== "") blocks.push({ kind: "text", text: prose.text });
    }
    const language = match[2]?.trim() ?? "";
    const code = (match[3] ?? "").replace(/\n$/, "");
    if (code !== "") {
      blocks.push({
        kind: "code",
        text: code,
        ...(language === "" ? {} : { language }),
      });
    }
    cursor = match.index + match[0].length;
  }
  const tail = markdown.slice(cursor);
  if (tail.trim() !== "") {
    const prose = formatProseForWatch(tail);
    imageCount += prose.imageCount;
    if (prose.text !== "") blocks.push({ kind: "text", text: prose.text });
  }
  return {
    text: blocks.map((block) => block.text).join("\n\n"),
    blocks,
    imageCount,
  };
}

export interface WatchContextMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly blocks: ReadonlyArray<WatchTextBlock>;
  readonly imageCount?: number;
}

const attachmentImageCount = (
  attachments: ReadonlyArray<{ readonly type: string; readonly mimeType?: string }> | undefined,
): number =>
  (attachments ?? []).filter(
    (attachment) =>
      attachment.type === "image" ||
      (typeof attachment.mimeType === "string" &&
        attachment.mimeType.toLowerCase().startsWith("image/")),
  ).length;

const isDirectUserMessage = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
): boolean =>
  (item.createdBy === undefined || item.createdBy === "user") &&
  item.scheduledTaskId === undefined &&
  item.senderThreadId === undefined &&
  item.linkedSender === undefined &&
  item.idleCompaction === undefined &&
  item.workflowScript !== true &&
  !isQuestionAnswerMessageId(item.messageId) &&
  !isSnoozeTellMessageId(item.messageId) &&
  !item.messageId.startsWith(LEAD_NOTE_MESSAGE_PREFIX) &&
  !item.messageId.startsWith(LEAD_FRESH_MESSAGE_PREFIX);

/** Context messages shown to the user before a pending card, newest first, in full. */
export function watchContextMessagesBeforeQuestion(input: {
  readonly isLead: boolean;
  readonly leadSince: number | null;
  readonly requestId: string;
  readonly askedAt: number | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): ReadonlyArray<WatchContextMessage> {
  const messageById = new Map((input.messages ?? []).map((message) => [message.id, message]));
  const ordered = [...input.turnItems]
    .sort((left, right) => left.ordinal - right.ordinal || left.id.localeCompare(right.id))
    .map((item) => ({ item }));
  // Reuse the same lead row filter as the conversation so visible replies without send_to_user
  // stay included while hidden notes, reasoning, tool calls, and system prompts never appear.
  const shownRows = input.isLead
    ? filterLeadRows(
        ordered,
        { isWorking: true, leadSince: input.leadSince },
        ({ item }) => {
          if (item.type === "assistant_message") {
            const stored = messageById.get(item.messageId);
            const rawText = stored !== undefined && item.textOmitted ? stored.text : item.text;
            return leadReplyKind(rawText);
          }
          if (item.type === "user_message") return isDirectUserMessage(item) ? "user" : "hidden";
          if (item.type !== "dynamic_tool") return leadItemTypeKind(item.type);
          return leadToolShows(item) ?? "hidden";
        },
        ({ item }) => item.runId,
        rowStartedAt,
      )
    : ordered;
  const { before } = rowsBeforeQuestion(shownRows, input.requestId, input.askedAt);

  const visible: Array<WatchContextMessage> = [];
  for (const { item } of before) {
    if (item.type === "user_message") {
      if (!isDirectUserMessage(item)) continue;
      const stored = messageById.get(item.messageId);
      const rawText = stored !== undefined && item.textOmitted ? stored.text : item.text;
      const formatted = watchFormattedContent(rawText);
      const images =
        formatted.imageCount +
        attachmentImageCount(stored?.attachments?.length ? stored.attachments : item.attachments);
      if (formatted.blocks.length === 0 && images === 0) continue;
      visible.push({
        role: "user",
        text: formatted.text,
        blocks: formatted.blocks,
        ...(images > 0 ? { imageCount: images } : {}),
      });
      continue;
    }
    if (item.type === "dynamic_tool") {
      if (item.status !== "completed") continue;
      const sent = sentMessageFromToolItem(item);
      if (sent === undefined) continue;
      const formatted = watchFormattedContent(sent);
      const images = formatted.imageCount + toolOutputImages(item.output).length;
      if (formatted.blocks.length === 0 && images === 0) continue;
      visible.push({
        role: "assistant",
        text: formatted.text,
        blocks: formatted.blocks,
        ...(images > 0 ? { imageCount: images } : {}),
      });
      continue;
    }
    if (item.type === "assistant_message") {
      const stored = messageById.get(item.messageId);
      const rawText = stored !== undefined && item.textOmitted ? stored.text : item.text;
      const formatted = watchFormattedContent(rawText);
      const images =
        formatted.imageCount +
        attachmentImageCount(stored?.attachments?.length ? stored.attachments : item.attachments);
      if (formatted.blocks.length === 0 && images === 0) continue;
      visible.push({
        role: "assistant",
        text: formatted.text,
        blocks: formatted.blocks,
        ...(images > 0 ? { imageCount: images } : {}),
      });
    }
  }

  if (visible.length === 0) return [];
  const lastUserIndex = visible.findLastIndex((entry) => entry.role === "user");
  const afterUser = lastUserIndex === -1 ? visible : visible.slice(lastUserIndex + 1);
  if (afterUser.length > 0) return [...afterUser].reverse();
  const prevAssistant = visible
    .slice(0, lastUserIndex)
    .findLast((entry) => entry.role === "assistant");
  const lastUser = visible[lastUserIndex]!;
  return prevAssistant === undefined ? [lastUser] : [lastUser, prevAssistant];
}
