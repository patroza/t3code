/** Fork: whether what the user said here is what the server already has for the question. */
import type { CardAnswer } from "./cardAnswerState.ts";
import {
  normalizeSelectedOptionValues,
  type PendingUserInputDraftAnswer,
} from "./pendingUserInput.ts";

type Said = Readonly<Record<string, unknown>>;

/** Picked options by their value, in any order, and typed text without the space around it. */
const saidTo = (question: CardAnswer["questions"][number], answers: Said): string => {
  const parts = [answers[question.id]]
    .flat()
    .flatMap((part) => (typeof part === "string" && part.trim() !== "" ? [part] : []));
  const values = parts.map(
    (part) => normalizeSelectedOptionValues(question, [part])[0] ?? part.trim(),
  );
  return JSON.stringify([...new Set(values)].sort());
};

/**
 * The same for what is entered in a thread's own message field, where the question is not known.
 * Each question for itself: what counted for one says nothing about what was written for another.
 */
export const isSameDraft = (
  {
    customAnswer = "",
    selectedOptionValues = [],
    attachmentCount = 0,
  }: PendingUserInputDraftAnswer,
  counted: unknown,
): boolean => {
  const said = (parts: ReadonlyArray<unknown>) =>
    JSON.stringify(
      [...new Set(parts.map((part) => (typeof part === "string" ? part.trim() : part)))]
        .filter((part) => part !== "" && part !== undefined)
        .sort(),
    );
  return (
    attachmentCount === 0 &&
    said([...selectedOptionValues, customAnswer]) === said([counted].flat())
  );
};

/** False for an answer with files: the server's record does not say which ones counted. */
export const isSameAnswer = (
  { answers, attachmentsByQuestionId, questions }: CardAnswer,
  counted: Said | undefined,
): boolean =>
  answers !== null &&
  counted !== undefined &&
  questions.length > 0 &&
  Object.values(attachmentsByQuestionId ?? {}).every((files) => files.length === 0) &&
  questions.every((question) => saidTo(question, answers) === saidTo(question, counted));
