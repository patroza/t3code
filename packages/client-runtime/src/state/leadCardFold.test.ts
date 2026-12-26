import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { finishThreadMessageJump, pendingThreadMessageJump } from "../threadMessageJump.ts";
import {
  foldCards,
  foldedCardPage,
  jumpToPlace,
  openCard,
  placeRequest,
  questionLine,
  questionPlace,
} from "./leadCardFold.ts";
import type { LeadCard } from "./leadThreads.ts";

const card = (id: string, question = "Which one?"): LeadCard => ({
  id,
  thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(id) },
  title: id,
  machine: null,
  own: false,
  question: {
    requestId: RuntimeRequestId.make(id),
    createdAt: "2026-12-26T10:00:00.000Z",
    responseCapability: "live",
    dismissible: true,
    questions: [{ id: "q", header: "Question", question, multiSelect: false, options: [] }],
  },
  waitsFor: null,
  workflows: [],
});

it("stays folded until it is opened or a new question arrives", () => {
  const [first, second] = [card("first"), card("second")];
  const folded = foldCards([first, second], "second");
  expect(foldedCardPage([first, second], folded)).toMatchObject({ card: second, isFolded: true });
  // One was answered elsewhere: that is no reason to open the other.
  expect(foldedCardPage([first], folded)).toMatchObject({ card: first, isFolded: true });
  const third = card("third");
  expect(foldedCardPage([first, second, third], folded)).toMatchObject({
    card: third,
    isFolded: false,
  });
  expect(foldedCardPage([first, second], openCard("second"))).toMatchObject({
    card: second,
    isFolded: false,
  });
});

it("shows the question's beginning without its Markdown", () => {
  expect(
    questionLine(card("a", "## Release\n\n- **Shall** [#982](https://x.y/982) go `live`?")),
  ).toBe("Release Shall #982 go live?");
});

const at = (time: string) => DateTime.makeUnsafe(`2026-12-26T${time}:00.000Z`);
const sent = (id: string, time: string) => ({
  item: {
    type: "dynamic_tool",
    id,
    toolName: "mcp__t3-code__send_to_user",
    status: "completed",
    startedAt: at(time),
    updatedAt: at(time),
    input: { message: id },
    output: { structuredContent: { sentMessage: id } },
  },
});
const rowsOf = (...rows: ReadonlyArray<unknown>) => rows as Parameters<typeof questionPlace>[0];

it("finds the lead's last message before the question, or the closest one that is loaded", () => {
  const rows = rowsOf(
    sent("early", "08:00"),
    {
      item: {
        type: "user_message",
        messageId: "mine",
        startedAt: at("09:30"),
        updatedAt: at("09:30"),
      },
    },
    sent("details", "09:59"),
    sent("later", "10:30"),
  );
  const asked = Date.parse("2026-12-26T10:00:00.000Z");
  expect(questionPlace(rows, asked)).toBe("details");
  expect(questionPlace(rowsOf(sent("later", "10:30")), asked)).toBe("later");
  expect(questionPlace(rowsOf(), asked)).toBeNull();
});

it("jumps once the thread's rows are there", () => {
  const request = placeRequest("lead", card("a"), 0);
  expect(jumpToPlace(request, [], 1_000)).toBe(false);
  expect(pendingThreadMessageJump("lead")).toBeNull();
  expect(jumpToPlace(request, rowsOf(sent("details", "09:59")), 1_000)).toBe(true);
  expect(pendingThreadMessageJump("lead")).toBe("details");
  finishThreadMessageJump("lead");
  // Never opened in time: a later plain visit does not jump.
  expect(jumpToPlace(request, rowsOf(sent("details", "09:59")), 60_000)).toBe(true);
  expect(pendingThreadMessageJump("lead")).toBeNull();
});
