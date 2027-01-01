import { expect, it } from "vite-plus/test";

import type { CardAnswer } from "./cardAnswerState.ts";
import { isSameAnswer } from "./sameAnswer.ts";

const question = (id: string) => ({
  id,
  header: "Question",
  question: "Which?",
  options: [
    { label: "Small", value: "s", description: "" },
    { label: "Large", value: "l", description: "" },
  ],
});
const said = (answers: CardAnswer["answers"], more: object = {}) =>
  ({ answers, questions: [question("size")], ...more }) as unknown as CardAnswer;

it.each<[string, CardAnswer, Record<string, unknown> | undefined, boolean]>([
  ["an option, alone or in a list", said({ size: "s" }), { size: ["s"] }, true],
  ["several in another order", said({ size: ["s", "l"] }), { size: ["l", "s"] }, true],
  ["one of several", said({ size: ["s", "l"] }), { size: ["s"] }, false],
  ["typed text", said({ size: "In between " }), { size: "In between" }, true],
  ["other text", said({ size: "In between" }), { size: "s" }, false],
  [
    "a file",
    said({ size: "s" }, { attachmentsByQuestionId: { size: [{}] } }),
    { size: "s" },
    false,
  ],
  ["no word on how it ended", said({ size: "s" }), undefined, false],
  ["a dismissal", said(null), { size: "s" }, false],
])("compares %s", (_name, answer, counted, same) => {
  expect(isSameAnswer(answer, counted)).toBe(same);
});
