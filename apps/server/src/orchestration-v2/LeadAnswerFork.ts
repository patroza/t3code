/**
 * Fork: the user's answer to a lead's question, given on the notification itself. The phone signs
 * it with a key scoped to notified questions, because its own sign-in is out of reach while locked.
 */
// oxlint-disable effecttsgo/node-builtin-import -- Effect's Crypto has no createHmac or timingSafeEqual.
import * as NodeCrypto from "node:crypto";

import { CommandId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { hasCodeBlock, questionText } from "@t3tools/shared/userCards";
import * as Schema from "effect/Schema";

export const LEAD_ANSWER_PATH = "/api/lead-notify/answer";
/** Apple shows four buttons at most, and the reply field is one. */
const MAX_CHOICES = 3;
/** Expo and Apple take 4,096 bytes with everything around it. */
const MAX_TEXT_BYTES = 2_000;
/** A provider names its requests, and some names are long. */
const MAX_ID_LENGTH = 600;
const MAX_REPLY_LENGTH = 4_000;

const LeadAnswer = Schema.Struct({
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  answer: Schema.Union([
    Schema.Struct({ choice: Schema.Number }),
    Schema.Struct({ text: Schema.String }),
  ]),
});
export type LeadAnswer = typeof LeadAnswer.Type;
export const decodeLeadAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(LeadAnswer));

/** "over": answered elsewhere, or taken back. "refused": it waits still, but takes no such answer. */
export type LeadAnswerOutcome = "accepted" | "over" | "refused";

type Question = OrchestrationV2UserInputQuestion;

/** The one question a notification can take an answer to, or null. */
const answerableQuestion = (questions: ReadonlyArray<Question>): Question | null => {
  const [question, ...others] = questions;
  return question !== undefined && others.length === 0 && question.allowCustomAnswer !== false
    ? question
    : null;
};

const choicesOf = ({ multiSelect, options }: Question) =>
  multiSelect === true ? [] : options.slice(0, MAX_CHOICES);

export interface PhoneQuestion {
  readonly text: string;
  /** How many options have a button. Null when it can only be answered in the app. */
  readonly choices: number | null;
}

/** The whole question with its options. Only what is all there to read can be answered there. */
export function phoneQuestion(
  threadId: string,
  requestId: string,
  questions: ReadonlyArray<Question>,
  /** For one that does not fit. */
  short: string,
): PhoneQuestion {
  const question = answerableQuestion(questions);
  const inApp = { text: `${short}\n\nOpen it to read all of it and answer.`, choices: null };
  if (question === null || hasCodeBlock(question.question)) return inApp;
  if (threadId.length + requestId.length > MAX_ID_LENGTH) return inApp;
  const { options } = question;
  const choices = choicesOf(question).length;
  const lines = options.map(({ label, description }, index) =>
    [
      `${index + 1}. ${label}`,
      ...(description === label ? [] : [questionText(description).replace(/\s+/g, " ")]),
    ].join(" – "),
  );
  const rest =
    choices === options.length
      ? []
      : [
          choices === 0
            ? "Open it to pick from these."
            : choices + 1 === options.length
              ? `Open it to pick ${options.length}.`
              : `Open it to pick ${choices + 1} to ${options.length}.`,
        ];
  const text = [
    questionText(question.question),
    ...(lines.length === 0 ? [] : [lines.join("\n")]),
    ...rest,
  ].join("\n\n");
  return Buffer.byteLength(text) > MAX_TEXT_BYTES ? inApp : { text, choices };
}

/** The iOS category the app registers for this many options. See apps/mobile leadAnswer.ts. */
export const answerCategory = (choices: number): string => `lead-answer-${choices}`;

/** The command that gives this answer, or null when the question takes no such answer. */
export function answerCommand(
  { threadId, requestId, answer }: LeadAnswer,
  questions: ReadonlyArray<Question>,
  watch = false,
): OrchestrationV2Command | null {
  const question = answerableQuestion(questions);
  if (question === null) return null;
  if (watch && question.multiSelect) return null;
  const option =
    "choice" in answer
      ? (watch ? question.options : choicesOf(question))[answer.choice - 1]
      : undefined;
  const value = "choice" in answer ? (option?.value ?? option?.label) : answer.text.trim();
  if (value === undefined || value === "" || value.length > MAX_REPLY_LENGTH) return null;
  // The same answer given twice is one command, so the second one gets the first one's outcome.
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, requestId, "choice" in answer, value]))
    .digest("hex");
  return {
    type: "runtime-request.respond",
    commandId: CommandId.make(`lead-notify-answer:${digest}`),
    threadId,
    requestId,
    answers: { [question.id]: value },
    createdBy: "user",
    creationSource: "mobile",
  };
}

const sign = (key: string, text: string) =>
  NodeCrypto.createHmac("sha256", Buffer.from(key, "base64")).update(text).digest();

export const isSignedWith = (key: string, body: string, signature: string): boolean => {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  return NodeCrypto.timingSafeEqual(sign(key, body), Buffer.from(signature, "hex"));
};

/** Shows the phone that the outcome is this server's word on this very answer. */
export const outcomeProof = (
  key: string,
  signature: string,
  outcome: LeadAnswerOutcome | "question",
): string => sign(key, `${signature}:${outcome}`).toString("hex");

export const decodeWatchRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      watch: Schema.String,
      nonce: Schema.String,
      answer: Schema.optional(LeadAnswer.fields.answer),
    }),
  ),
);

export function watchReference(threadId: string, requestId: string) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, requestId]))
    .digest("base64url");
}

// A saved address can be plain HTTP. Bind the encrypted reply to this signed, nonce-bearing request.
export function sealWatchQuestion(
  key: string,
  signature: string,
  iv: Uint8Array,
  questions: ReadonlyArray<Question>,
) {
  const question = answerableQuestion(questions);
  if (!question || question.multiSelect) return undefined;
  const secret = NodeCrypto.hkdfSync(
    "sha256",
    Buffer.from(key, "base64"),
    "",
    "t3-watch-question",
    32,
  );
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", Buffer.from(secret), iv);
  cipher.setAAD(Buffer.from(signature));
  const content = JSON.stringify({
    question: question.question,
    options: question.options.map(({ label, description }) => ({ label, description })),
  });
  return Buffer.concat([iv, cipher.update(content), cipher.final(), cipher.getAuthTag()]).toString(
    "base64",
  );
}
