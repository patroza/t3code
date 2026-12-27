import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { foldCards, foldedCardPage, openCard, questionLine } from "./leadCardFold.ts";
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
  expect(questionLine(card("a", "Did it work?\n\n```powershell\n$b = 1\n```"))).toBe(
    "Did it work? $b = 1",
  );
});
