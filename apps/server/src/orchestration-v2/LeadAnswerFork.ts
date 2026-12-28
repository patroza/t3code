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
import {
  watchFormattedContent,
  type WatchContextMessage,
  type WatchTextBlock,
} from "@t3tools/shared/leadView";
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

/** One single-choice question an older v1 watch app can show and answer. */
const watchQuestion = (questions: ReadonlyArray<Question>): Question | null => {
  const [question, ...others] = questions;
  return question !== undefined &&
    others.length === 0 &&
    question.multiSelect !== true &&
    (question.options.length > 0 || question.allowCustomAnswer !== false)
    ? question
    : null;
};

/** Any pending question card (single or multi-question, single or multi-select) the watch can open. */
const watchQuestions = (questions: ReadonlyArray<Question>): ReadonlyArray<Question> | null =>
  questions.length > 0 &&
  questions.every((question) => question.options.length > 0 || question.allowCustomAnswer !== false)
    ? questions
    : null;

/** WatchConnectivity sendMessage caps dictionaries at 64 KiB; leave headroom for plist framing. */
const MAX_WATCH_PAYLOAD_BYTES = 48 * 1_024;
const WATCH_ELLIPSIS = "…";

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** Clips text at a Unicode code-point boundary so its JSON string fits within maxBytes, visibly marked. */
function clipJsonBytes(text: string, maxBytes: number): string {
  if (jsonByteLength(text) <= maxBytes) return text;
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${chars.slice(0, mid).join("").trimEnd()}${WATCH_ELLIPSIS}`;
    if (jsonByteLength(candidate) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const kept = `${chars.slice(0, low).join("").trimEnd()}${WATCH_ELLIPSIS}`;
  return jsonByteLength(kept) <= maxBytes ? kept : WATCH_ELLIPSIS;
}

/** Shares a byte budget evenly across strings so shorter entries stay intact and longer ones clip. */
function fitStringsToBytes(texts: ReadonlyArray<string>, totalBudget: number): Array<string> {
  const sizes = texts.map(jsonByteLength);
  if (sizes.reduce((sum, n) => sum + n, 0) <= totalBudget) return [...texts];
  const minBytes = jsonByteLength(WATCH_ELLIPSIS);
  const perItem = Math.max(minBytes, Math.floor(totalBudget / Math.max(1, texts.length)));
  // Water-fill: items already below the cap keep their exact bytes; leftovers go to longer ones.
  let remaining = totalBudget;
  let unclipped = texts.map((_, index) => index);
  const caps = new Array<number>(texts.length).fill(perItem);
  while (unclipped.length > 0) {
    const share = Math.max(minBytes, Math.floor(remaining / unclipped.length));
    const small = unclipped.filter((index) => sizes[index]! <= share);
    if (small.length === 0) {
      for (const index of unclipped) caps[index] = share;
      break;
    }
    for (const index of small) {
      caps[index] = sizes[index]!;
      remaining -= sizes[index]!;
    }
    unclipped = unclipped.filter((index) => sizes[index]! > share);
  }
  return texts.map((text, index) => clipJsonBytes(text, caps[index]!));
}

interface WatchPayloadOption {
  readonly label: string;
  readonly description?: string | undefined;
}

interface WatchPayload {
  readonly question: string;
  readonly options: ReadonlyArray<WatchPayloadOption>;
  readonly allowCustomAnswer?: false;
}

/** Fits the whole watch JSON payload into MAX_WATCH_PAYLOAD_BYTES without dropping any option. */
function fitWatchPayload(payload: WatchPayload): WatchPayload {
  if (jsonByteLength(payload) <= MAX_WATCH_PAYLOAD_BYTES) return payload;
  let { question } = payload;
  let labels = payload.options.map(({ label }) => label);
  let descriptions = payload.options.map(({ description }) => description);
  const build = (): WatchPayload => ({
    question,
    options: labels.map((label, index) => {
      const description = descriptions[index];
      return description === undefined ? { label } : { label, description };
    }),
    ...(payload.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
  });

  // 1. Reserve at least half the payload for the question + option labels; clip long descriptions first.
  const descIndexes = descriptions.flatMap((d, index) => (d === undefined ? [] : [index]));
  if (descIndexes.length > 0) {
    const withoutDescs: WatchPayload = {
      question,
      options: labels.map((label) => ({ label })),
      ...(payload.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
    };
    const descFieldOverhead = descIndexes.length * Buffer.byteLength(',"description":', "utf8");
    const descBudget = Math.max(
      descIndexes.length * jsonByteLength(WATCH_ELLIPSIS),
      MAX_WATCH_PAYLOAD_BYTES -
        Math.min(jsonByteLength(withoutDescs), Math.floor(MAX_WATCH_PAYLOAD_BYTES * 0.65)) -
        descFieldOverhead,
    );
    const fitted = fitStringsToBytes(
      descIndexes.map((index) => descriptions[index]!),
      descBudget,
    );
    descriptions = [...descriptions];
    for (let i = 0; i < descIndexes.length; i += 1) {
      descriptions[descIndexes[i]!] = fitted[i]!;
    }
  }
  if (jsonByteLength(build()) <= MAX_WATCH_PAYLOAD_BYTES) return build();

  // 2. If option labels alone take too much room, clip long labels while preserving every option.
  const labelsOnlyBytes = labels.reduce((sum, label) => sum + jsonByteLength(label), 0);
  const maxLabelsBytes = Math.floor(MAX_WATCH_PAYLOAD_BYTES * 0.25);
  if (labelsOnlyBytes > maxLabelsBytes) {
    labels = fitStringsToBytes(labels, maxLabelsBytes);
  }
  if (jsonByteLength(build()) <= MAX_WATCH_PAYLOAD_BYTES) return build();

  // 3. Fit the question body into whatever bytes remain, visibly cut with "…".
  const shellBytes = jsonByteLength({ ...build(), question: "" }) - jsonByteLength("");
  const questionBudget = Math.max(
    jsonByteLength(WATCH_ELLIPSIS),
    MAX_WATCH_PAYLOAD_BYTES - shellBytes,
  );
  question = clipJsonBytes(question, questionBudget);
  return build();
}

const choicesOf = ({ multiSelect, options }: Question) =>
  multiSelect === true ? [] : options.slice(0, MAX_CHOICES);

/**
 * What iOS 27 shows of a notification: one line of the subtitle and two of the body in a banner,
 * one and four in the list, and two and eight held open. It neither scrolls there nor says that
 * there is more. Only an Apple Watch scrolls. So the options come first.
 */
const LINE_WIDTH = 38;
const LINES_HELD_OPEN = 8;
const OPTIONS_WIDTH = 2 * LINE_WIDTH - 4;
const SUBTITLE_WIDTH = 2 * LINE_WIDTH;
const MAX_SUBTITLE_LENGTH = 160;

/** Chinese, Japanese and Korean characters take the room of two. */
const widthOf = (text: string) =>
  [...text].reduce((width, char) => width + (char >= "\u2E80" ? 2 : 1), 0);
const linesOf = (text: string) =>
  text
    .split("\n")
    .reduce((count, line) => count + Math.max(1, Math.ceil(widthOf(line) / LINE_WIDTH)), 0);

const clip = (text: string, width: number) => {
  if (widthOf(text) <= width) return text;
  let kept = "";
  for (const char of text) {
    if (widthOf(kept + char) >= width) break;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
};

/** Every option in the first two lines. When they are too long, the longest give way first. */
const optionsLine = (labels: ReadonlyArray<string>) => {
  const room = OPTIONS_WIDTH - labels.length * 5;
  let width = Math.max(...labels.map(widthOf));
  while (width > 6 && labels.reduce((sum, each) => sum + Math.min(widthOf(each), width), 0) > room)
    width -= 1;
  return labels.map((label, index) => `${index + 1} ${clip(label, width)}`).join(" · ");
};

/** The sentence that asks, or the first one when none does. */
const askingSentence = (text: string) => {
  const sentences = text.split(/(?<=[.!?…])\s+|(?<=[。！？])|\n+/).filter((one) => one !== "");
  return sentences.find((one) => /[?？]$/.test(one)) ?? sentences[0] ?? "";
};

const without = (text: string, sentence: string) =>
  text.startsWith(sentence)
    ? text.slice(sentence.length).trim()
    : text.endsWith(sentence)
      ? text.slice(0, -sentence.length).trim()
      : text;

export interface PhoneQuestion {
  /** What is asked, when the text starts with the options. */
  readonly subtitle?: string;
  readonly text: string;
  /** How many options have a button. Null when it can only be answered in the app. */
  readonly choices: number | null;
  /** True when the Apple Watch app can display and answer this question. */
  readonly watchable?: boolean;
}

const openFor = (choices: number, all: number) =>
  choices === all
    ? null
    : choices === 0
      ? "Open it to pick from these."
      : choices + 1 === all
        ? `Open it to pick ${all}.`
        : `Open it to pick ${choices + 1} to ${all}.`;

/** The whole question, its options first. One that is not all in it can only be answered in the app. */
export function phoneQuestion(
  threadId: string,
  requestId: string,
  questions: ReadonlyArray<Question>,
  /** For one that does not fit. */
  short: string,
): PhoneQuestion {
  const watchable = watchQuestions(questions) !== null;
  const toRead = "Open it to read all of it and answer.";
  const [question] = questions;
  if (question === undefined || questions.length > 1) {
    return { text: `${short}\n\n${toRead}`, choices: null, watchable };
  }
  const { options } = question;
  const whole = questionText(question.question);
  const asked = askingSentence(whole);
  const subtitle = clip(asked.replace(/^• /, ""), MAX_SUBTITLE_LENGTH);
  const labels = options.map(({ label }) => label.replace(/\s+/g, " ").trim());
  const overview = labels.length === 0 ? [] : [optionsLine(labels)];
  const inApp: PhoneQuestion =
    overview.length === 0
      ? { text: `${short}\n\n${toRead}`, choices: null, watchable }
      : { subtitle, text: [...overview, toRead, short].join("\n"), choices: null, watchable };
  if (Buffer.byteLength(inApp.text) > MAX_TEXT_BYTES) {
    return { text: `${short}\n\n${toRead}`, choices: null, watchable };
  }
  if (answerableQuestion(questions) === null || hasCodeBlock(question.question)) return inApp;
  if (threadId.length + requestId.length > MAX_ID_LENGTH) return inApp;

  const choices = choicesOf(question).length;
  if (overview.length === 0 && linesOf(whole) <= LINES_HELD_OPEN) {
    return { text: whole, choices, watchable };
  }
  const lines = options.map(({ description }, index) =>
    [
      `${index + 1}. ${labels[index]}`,
      ...(description === options[index]?.label
        ? []
        : [questionText(description).replace(/\s+/g, " ")]),
    ].join(" – "),
  );
  const saysMore =
    options.some(({ label, description }) => description !== label) ||
    overview.some((line) => line.includes("…"));
  const rest = [
    // Said twice, it would only push the rest out of sight.
    widthOf(asked) <= SUBTITLE_WIDTH ? without(whole, asked) : whole,
    ...(saysMore ? [lines.join("\n")] : []),
  ]
    .filter((part) => part !== "")
    .join("\n\n");
  const inTheApp = openFor(choices, options.length);
  const textWith = (hint: string | null) =>
    [[...overview, ...(hint === null ? [] : [hint])].join("\n"), rest]
      .filter((part) => part !== "")
      .join(hint === null ? "\n\n" : "\n");
  const text = textWith(inTheApp);
  const full =
    inTheApp === null && linesOf(text) > LINES_HELD_OPEN
      ? textWith("Cut off below? Open it to read on.")
      : text;
  return Buffer.byteLength(subtitle + full) > MAX_TEXT_BYTES
    ? inApp
    : { subtitle, text: full, choices, watchable };
}

/** The iOS category the app registers for this many options. See apps/mobile leadAnswer.ts. */
export const answerCategory = (choices: number): string => `lead-answer-${choices}`;

/** The command that gives this answer, or null when the question takes no such answer. */
export function answerCommand(
  { threadId, requestId, answer }: LeadAnswer,
  questions: ReadonlyArray<Question>,
  watch = false,
): OrchestrationV2Command | null {
  const question = watch ? watchQuestion(questions) : answerableQuestion(questions);
  if (question === null) return null;
  if ("text" in answer && question.allowCustomAnswer === false) return null;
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

export type WatchAnswersMap = Readonly<Record<string, string | ReadonlyArray<string>>>;

/** The command that submits answers for any single- or multi-question / multi-select watch card. */
export function watchAnswersCommand(
  {
    threadId,
    requestId,
    answers,
  }: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly answers: WatchAnswersMap;
  },
  questions: ReadonlyArray<Question>,
): OrchestrationV2Command | null {
  const validQuestions = watchQuestions(questions);
  if (validQuestions === null) return null;
  const questionIds = new Set(validQuestions.map((question) => question.id));
  if (!Object.keys(answers).every((id) => questionIds.has(id))) return null;

  const normalized: Record<string, string | Array<string>> = {};
  for (const question of validQuestions) {
    const raw = answers[question.id];
    const optionValues = question.options.map((option) => option.value ?? option.label.trim());
    const matchOption = (candidate: string): string | null => {
      if (question.options.some((option) => option.value === candidate)) return candidate;
      const trimmed = candidate.trim();
      return trimmed.length > 0 &&
        question.options.some(
          (option) => option.value === undefined && option.label.trim() === trimmed,
        )
        ? trimmed
        : null;
    };

    if (raw === undefined) {
      if (question.required === false) continue;
      return null;
    }

    if (question.multiSelect === true) {
      if (Array.isArray(raw)) {
        const picked = Array.from(
          new Set(raw.map(matchOption).filter((value): value is string => value !== null)),
        );
        if (picked.length !== raw.length) return null;
        if (picked.length === 0) {
          if (question.required === true) return null;
          normalized[question.id] = [];
          continue;
        }
        if (picked.length < (question.minSelections ?? 1)) return null;
        normalized[question.id] = picked;
        continue;
      }
      if (
        typeof raw !== "string" ||
        question.allowCustomAnswer === false ||
        (question.required === true && question.minSelections !== undefined)
      ) {
        return null;
      }
      const text = raw.trim();
      if (text === "" || text.length > MAX_REPLY_LENGTH) return null;
      normalized[question.id] = text;
      continue;
    }

    if (typeof raw !== "string") return null;
    const matched = matchOption(raw);
    if (matched !== null) {
      normalized[question.id] = matched;
      continue;
    }
    const text = raw.trim();
    if (text === "") {
      if (question.required === false) {
        if (question.options.length === 0) normalized[question.id] = "";
        continue;
      }
      return null;
    }
    if (question.allowCustomAnswer === false || text.length > MAX_REPLY_LENGTH) return null;
    if (optionValues.includes(text)) {
      normalized[question.id] = text;
      continue;
    }
    normalized[question.id] = text;
  }

  if (Object.keys(normalized).length === 0) return null;
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, requestId, "watch-v2", normalized]))
    .digest("hex");
  return {
    type: "runtime-request.respond",
    commandId: CommandId.make(`lead-notify-answer:${digest}`),
    threadId,
    requestId,
    answers: normalized,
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
  outcome: LeadAnswerOutcome | "question" | "messages",
): string => sign(key, `${signature}:${outcome}`).toString("hex");

export const decodeWatchRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      watch: Schema.String,
      nonce: Schema.String,
      full: Schema.optional(Schema.Boolean),
      action: Schema.optional(Schema.Literal("messages")),
      answer: Schema.optional(LeadAnswer.fields.answer),
      answers: Schema.optional(
        Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      ),
    }),
  ),
);

export function watchReference(threadId: string, requestId: string) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, requestId]))
    .digest("base64url");
}

export interface WatchCardOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
  readonly descriptionBlocks?: ReadonlyArray<WatchTextBlock>;
  readonly preview?: string;
  readonly previewBlocks?: ReadonlyArray<WatchTextBlock>;
  readonly imageCount?: number;
}

export interface WatchCardQuestion {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly blocks: ReadonlyArray<WatchTextBlock>;
  readonly imageCount?: number;
  readonly options: ReadonlyArray<WatchCardOption>;
  readonly multiSelect?: boolean;
  readonly minSelections?: number;
  readonly allowCustomAnswer?: boolean;
  readonly initialAnswer?: string;
  readonly required?: boolean;
}

export interface WatchCardPayloadV2 {
  readonly version: 2;
  readonly questions: ReadonlyArray<WatchCardQuestion>;
  readonly hasContext: boolean;
  readonly contextCount: number;
}

/**
 * Full watch card representation: preserves every question, option label, option description,
 * preview, code block, link URL, and image count without truncating any text.
 */
export function buildWatchCardPayload(
  questions: ReadonlyArray<Question>,
  contextCount = 0,
): WatchCardPayloadV2 | undefined {
  const valid = watchQuestions(questions);
  if (valid === null) return undefined;
  return {
    version: 2,
    hasContext: contextCount > 0,
    contextCount,
    questions: valid.map((question) => {
      const formattedQuestion = watchFormattedContent(question.question);
      return {
        id: question.id,
        ...(question.header.trim() === "" ? {} : { header: question.header.trim() }),
        question: formattedQuestion.text,
        blocks: formattedQuestion.blocks,
        ...(formattedQuestion.imageCount > 0 ? { imageCount: formattedQuestion.imageCount } : {}),
        options: question.options.map((option) => {
          const label = option.label.replace(/\s+/g, " ").trim();
          const value = option.value ?? option.label.trim();
          const hasDistinctDescription =
            option.description !== undefined &&
            option.description.trim() !== "" &&
            option.description.trim() !== option.label.trim();
          const formattedDesc = hasDistinctDescription
            ? watchFormattedContent(option.description)
            : null;
          const formattedPreview =
            option.preview !== undefined && option.preview.trim() !== ""
              ? watchFormattedContent(option.preview)
              : null;
          const optionImages =
            (formattedDesc?.imageCount ?? 0) + (formattedPreview?.imageCount ?? 0);
          return {
            label,
            value,
            ...(formattedDesc !== null &&
            (formattedDesc.text !== "" || formattedDesc.imageCount > 0)
              ? {
                  description: formattedDesc.text,
                  descriptionBlocks: formattedDesc.blocks,
                }
              : {}),
            ...(formattedPreview !== null &&
            (formattedPreview.text !== "" || formattedPreview.imageCount > 0)
              ? {
                  preview: formattedPreview.text,
                  previewBlocks: formattedPreview.blocks,
                }
              : {}),
            ...(optionImages > 0 ? { imageCount: optionImages } : {}),
          };
        }),
        ...(question.multiSelect === true ? { multiSelect: true } : {}),
        ...(question.minSelections === undefined ? {} : { minSelections: question.minSelections }),
        ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
        ...(question.initialAnswer === undefined ? {} : { initialAnswer: question.initialAnswer }),
        ...(question.required === undefined ? {} : { required: question.required }),
      };
    }),
  };
}

function sealWatchBytes(
  key: string,
  signature: string,
  iv: Uint8Array,
  info: string,
  content: string,
): string {
  const secret = NodeCrypto.hkdfSync("sha256", Buffer.from(key, "base64"), "", info, 32);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", Buffer.from(secret), iv);
  cipher.setAAD(Buffer.from(signature));
  return Buffer.concat([iv, cipher.update(content), cipher.final(), cipher.getAuthTag()]).toString(
    "base64",
  );
}

// A saved address can be plain HTTP. Bind the encrypted reply to this signed, nonce-bearing request.
export function sealWatchQuestion(
  key: string,
  signature: string,
  iv: Uint8Array,
  questions: ReadonlyArray<Question>,
  options?: { readonly full?: boolean; readonly contextCount?: number },
) {
  if (options?.full === true) {
    const payload = buildWatchCardPayload(questions, options.contextCount ?? 0);
    if (!payload) return undefined;
    return sealWatchBytes(key, signature, iv, "t3-watch-question", JSON.stringify(payload));
  }
  const question = watchQuestion(questions);
  if (!question) return undefined;
  const payload = fitWatchPayload({
    question: questionText(question.question),
    options: question.options.map(({ label, description }) => ({
      label: label.replace(/\s+/g, " ").trim(),
      description:
        description === undefined || description === label
          ? description
          : questionText(description).replace(/\s+/g, " "),
    })),
    ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
  });
  return sealWatchBytes(key, signature, iv, "t3-watch-question", JSON.stringify(payload));
}

export function sealWatchMessages(
  key: string,
  signature: string,
  iv: Uint8Array,
  messages: ReadonlyArray<WatchContextMessage>,
): string {
  return sealWatchBytes(key, signature, iv, "t3-watch-messages", JSON.stringify({ messages }));
}
