/**
 * Fork: the brief a lead carries into a fresh context. The lead writes it, but T3 Code owns the
 * user's decisions: the lead can add, replace or finish one, never leave one out. The brief lives
 * as text in the message that starts the fresh context, so it needs no table of its own.
 */
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** One thing the user said to the lead, numbered in order over the whole thread. */
export interface UserStatement {
  readonly number: number;
  readonly at: DateTime.Utc;
  readonly text: string;
}

export interface Decision {
  readonly id: string;
  readonly at: DateTime.Utc;
  readonly quote: string;
  readonly about: string;
}

/** What the user said elsewhere, as another agent told it. Never proof that the user said it. */
interface PassedOn {
  readonly id: string;
  readonly quote: string;
  readonly by: string;
  readonly about: string;
}

interface UserPromise {
  readonly id: string;
  readonly text: string;
}

export interface StoredBrief {
  readonly noteRunId: string;
  readonly writtenAt: DateTime.Utc;
  /** Every statement up to this number is accounted for, apart from the two lists below. */
  readonly through: number;
  readonly unsorted: ReadonlyArray<number>;
  readonly unread: ReadonlyArray<number>;
  readonly goal: string;
  readonly decisions: ReadonlyArray<Decision>;
  readonly retired: ReadonlyArray<string>;
  readonly rules: ReadonlyArray<string>;
  readonly doneWhen: ReadonlyArray<string>;
  readonly openQuestions: ReadonlyArray<string>;
  readonly passedOn: ReadonlyArray<PassedOn>;
  readonly promises: ReadonlyArray<UserPromise>;
  readonly handover: string;
}

const MAX_LISTED_CHARS = 80_000;
const MAX_LISTED_STATEMENT_CHARS = 20_000;
/** Decisions and passed-on wishes together. */
const MAX_WISH_CHARS = 30_000;
/** Models count badly, and a refused note leaves the lead on its long context. The next one makes room. */
const WISH_CHARS_GRACE = 3_000;
const MAX_PROMISE_CHARS = 6_000;
const MAX_UNSORTED_CHARS = 20_000;
const MAX_RETIRED_QUOTE_CHARS = 160;
/** A longer message is refused, and the lead would never start fresh again. Leaves room for the rules around the lists. */
const MAX_LISTS_CHARS = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - 12_000;

const text = (maxLength: number, description: string) =>
  Schema.String.check(Schema.isMaxLength(maxLength)).annotate({ description });
const lines = (description: string) =>
  Schema.Array(Schema.String.check(Schema.isMaxLength(300)))
    .check(Schema.isMaxLength(20))
    .annotate({ description });

export const LeadNote = Schema.Struct({
  goal: text(600, "What this lead is for, in one or two sentences."),
  decisions: Schema.Array(
    Schema.Struct({
      message: Schema.Int.annotate({ description: "Number of the user's message." }),
      quote: text(600, "The deciding words, copied exactly from that message."),
      about: text(200, "What it decides or answers, so the words make sense on their own."),
    }),
  ).annotate({ description: "New decisions of the user that still matter. Not the listed ones." }),
  replaced: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      by: Schema.Int.annotate({ description: "Number of the user's newer message." }),
    }),
  ).annotate({ description: "Listed decisions that a newer message of the user replaces." }),
  finished: Schema.Array(
    Schema.Struct({ id: Schema.String, why: text(200, "What was done.") }),
  ).annotate({
    description:
      "Listed single jobs that are done, and listed promises that are kept. Never a wish about how something looks or works, or how you work.",
  }),
  repeated: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sameAs: Schema.String.annotate({
        description:
          "Id of the decision that stays and says all of it. For a new decision, the number of its message.",
      }),
    }),
  ).annotate({
    description:
      "Listed decisions that another decision of the user fully says. A rule is not enough: rules are written anew each time.",
  }),
  passedOn: Schema.Array(
    Schema.Struct({
      quote: text(600, "The user's words as they were passed on to you."),
      by: text(200, "Who passed them on, and when the user is said to have said it."),
      about: text(200, "What it decides or answers."),
    }),
  ).annotate({
    description:
      "What the user decided or wished elsewhere, as another thread or agent told you, and still matters. Not the listed ones, and nothing the user said here.",
  }),
  promises: Schema.Array(
    text(300, "What you will do or tell them, and when. With links."),
  ).annotate({
    description:
      "What you promised the user and have not done yet, however small. Not the listed ones.",
  }),
  noDecision: Schema.Array(Schema.Int).annotate({
    description:
      "Numbers of the listed messages that hold no decision which still matters: questions, thanks, finished single jobs. Not a wish that is built.",
  }),
  rules: lines(
    "Rules and limits for the user's work. Not how T3 Code tells you to lead, and not a decision again.",
  ),
  doneWhen: lines("What counts as done."),
  openQuestions: lines("What still waits for the user."),
  handover: text(
    6_000,
    "What your next context must know beyond that: the state of each piece, who does it, what you warned of that is still open, what comes next, with full links.",
  ),
});
export type LeadNote = typeof LeadNote.Type;

const NOTE_TITLE = "Lead brief";

/** The result a note turn owes. The title marks its run, also when a restart continues it. */
export const LEAD_NOTE_OUTPUT_SCHEMA = ((): NonNullable<OrchestrationV2Run["outputSchema"]> => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(LeadNote);
  return {
    title: NOTE_TITLE,
    ...(schema as Record<string, Schema.Json>),
    ...(Object.keys(definitions).length === 0
      ? {}
      : { $defs: definitions as unknown as Schema.Json }),
  };
})();

export const isNoteRun = (run: Pick<OrchestrationV2Run, "outputSchema">): boolean =>
  run.outputSchema?.title === NOTE_TITLE;

const decodeNote = Schema.decodeUnknownOption(LeadNote);

const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();
const comparable = (value: string): string =>
  oneLine(value)
    .replace(/[“”„«»]/g, '"')
    .replace(/[‘’‚`´]/g, "'");

const total = (values: ReadonlyArray<{ readonly length: number }>): number =>
  values.reduce((sum, value) => sum + value.length, 0);

type Kept = Pick<StoredBrief, "decisions" | "passedOn" | "promises">;

const wishChars = ({ decisions, passedOn }: Omit<Kept, "promises">): number =>
  total([
    ...decisions.map(({ quote, about }) => quote + about),
    ...passedOn.map(({ quote, by, about }) => quote + by + about),
  ]);

/** The statements a note has to sort: everything since the last note, and what that one left. */
function statementsToSort(
  statements: ReadonlyArray<UserStatement>,
  previous: StoredBrief | null,
): { readonly listed: ReadonlyArray<UserStatement>; readonly unread: ReadonlyArray<number> } {
  const left = new Set([...(previous?.unsorted ?? []), ...(previous?.unread ?? [])]);
  const open = statements.filter(
    ({ number }) => number > (previous?.through ?? 0) || left.has(number),
  );
  // The newest first, so a long history is read back over several notes.
  const listed: Array<UserStatement> = [];
  const kept = previous === null ? "" : Object.values(renderKept(previous)).join("");
  let room = Math.min(MAX_LISTED_CHARS, MAX_LISTS_CHARS - kept.length);
  for (const statement of open.toReversed()) {
    room -= Math.min(statement.text.length, MAX_LISTED_STATEMENT_CHARS) + 40;
    if (room < 0 && listed.length > 0) break;
    listed.unshift(statement);
  }
  const shown = new Set(listed);
  return {
    listed,
    unread: open.filter((statement) => !shown.has(statement)).map(({ number }) => number),
  };
}

const PASSED_ON_ID = "passed-";
const PROMISE_ID = "promise-";
const nextNumber = (prefix: string, kept: ReadonlyArray<{ readonly id: string }> = []): number =>
  Math.max(0, ...kept.map(({ id }) => Number(id.slice(prefix.length)))) + 1;

/** The lists show ids in brackets, and some notes copy those. */
const bareId = (id: string): string => id.replace(/^\[|\]$/g, "");

type Merged = { readonly brief: StoredBrief } | { readonly problem: string };

/** Checks a note against what the user really wrote and merges it into the brief before it. */
export function mergeNote(input: {
  readonly value: unknown;
  readonly noteRunId: string;
  readonly submittedAt: DateTime.Utc;
  /** Everything the user said until the note was submitted. */
  readonly statements: ReadonlyArray<UserStatement>;
  readonly previous: StoredBrief | null;
}): Merged {
  // A server from before these lists asked for a note without them.
  const decoded = decodeNote(
    Predicate.isObject(input.value)
      ? { repeated: [], passedOn: [], promises: [], ...input.value }
      : input.value,
  );
  if (Option.isNone(decoded)) return { problem: "The note does not have the asked shape." };
  const note = decoded.value;
  const { previous } = input;
  const byNumber = new Map(input.statements.map((statement) => [statement.number, statement]));
  const problems: Array<string> = [];

  const known = new Map((previous?.decisions ?? []).map((decision) => [decision.id, decision]));
  const passed = new Map((previous?.passedOn ?? []).map((words) => [words.id, words]));
  const promised = new Map((previous?.promises ?? []).map((promise) => [promise.id, promise]));
  const retired: Array<string> = [];
  const retire = (id: string, reason: string) => {
    const words = known.get(id)?.quote ?? passed.get(id)?.quote ?? promised.get(id)?.text;
    if (words === undefined) {
      problems.push(`There is no decision, passed-on wish or promise ${id}.`);
      return;
    }
    for (const kept of [known, passed, promised]) kept.delete(id);
    const short =
      words.length > MAX_RETIRED_QUOTE_CHARS
        ? `${words.slice(0, MAX_RETIRED_QUOTE_CHARS)}…`
        : words;
    retired.push(`${JSON.stringify(short)} (${oneLine(reason)})`);
  };
  for (const { id: listed, by } of note.replaced) {
    const id = bareId(listed);
    const newer = byNumber.get(by);
    const decision = known.get(id);
    if (
      newer === undefined ||
      (decision !== undefined && DateTime.isLessThanOrEqualTo(newer.at, decision.at))
    ) {
      problems.push(`Decision ${id} can only be replaced by a newer message of the user.`);
      continue;
    }
    retire(id, `replaced by message ${by}`);
  }
  for (const { id: listed, why } of note.finished) {
    const id = bareId(listed);
    if (oneLine(why) === "") problems.push(`Say what was done for decision ${id}.`);
    else retire(id, `finished: ${why}`);
  }
  const repeated = note.repeated.map(({ id, sameAs }) => ({
    id: bareId(id),
    sameAs: bareId(sameAs),
  }));
  for (const { id, sameAs } of repeated) {
    if (promised.has(id)) problems.push(`Promise ${id} is only over when it is finished.`);
    else retire(id, `decision ${sameAs} says it`);
  }

  const quoted = new Set<number>();
  const added: Array<Decision> = [];
  const usedIds = new Set((previous?.decisions ?? []).map(({ id }) => id));
  for (const { message, quote, about } of note.decisions) {
    const statement = byNumber.get(message);
    const words = comparable(quote);
    if (statement === undefined || words === "" || !comparable(statement.text).includes(words)) {
      problems.push(`"${oneLine(quote).slice(0, 120)}" is not in the user's message ${message}.`);
      continue;
    }
    quoted.add(message);
    const same = [...known.values(), ...added].some(
      (decision) => comparable(decision.quote) === words && +decision.at === +statement.at,
    );
    if (same) continue;
    let id = String(message);
    for (let part = 2; usedIds.has(id); part += 1) id = `${message}.${part}`;
    usedIds.add(id);
    added.push({ id, at: statement.at, quote: oneLine(quote), about: oneLine(about) });
  }

  const passedOn = [...passed.values()];
  let nextPassed = nextNumber(PASSED_ON_ID, previous?.passedOn);
  for (const { quote, by, about } of note.passedOn) {
    const words = oneLine(quote);
    if (words === "" || passedOn.some((kept) => comparable(kept.quote) === comparable(words))) {
      continue;
    }
    if (oneLine(by) === "") {
      problems.push(`Say who passed on "${words.slice(0, 120)}".`);
      continue;
    }
    const id = `${PASSED_ON_ID}${nextPassed++}`;
    passedOn.push({ id, quote: words, by: oneLine(by), about: oneLine(about) });
  }
  const promises = [...promised.values()];
  let nextPromise = nextNumber(PROMISE_ID, previous?.promises);
  for (const promise of note.promises.map(oneLine)) {
    if (promise === "" || promises.some((kept) => kept.text === promise)) continue;
    promises.push({ id: `${PROMISE_ID}${nextPromise++}`, text: promise });
  }

  const { listed, unread } = statementsToSort(input.statements, previous);
  const without = new Set(note.noDecision);
  const unsorted = listed.filter(({ number }) => !quoted.has(number) && !without.has(number));
  const decisions = [...known.values(), ...added];
  for (const { id, sameAs } of repeated) {
    if (!decisions.some((decision) => decision.id === sameAs)) {
      problems.push(
        `Decision ${id} can only be repeated by a decision that stays, and ${sameAs} is none.`,
      );
    }
  }
  if (total(unsorted.map((statement) => statement.text)) > MAX_UNSORTED_CHARS) {
    problems.push(
      `Too many messages are not sorted: ${unsorted.map(({ number }) => number).join(", ")}. Quote their decisions or list them under noDecision.`,
    );
  }
  const length = wishChars({ decisions, passedOn });
  if (length > MAX_WISH_CHARS + WISH_CHARS_GRACE) {
    problems.push(
      `Decisions and passed-on wishes together have ${length} characters, ${length - MAX_WISH_CHARS} too many. List more of the kept ones under finished, replaced or repeated.`,
    );
  }
  if (total(promises.map((promise) => promise.text)) > MAX_PROMISE_CHARS) {
    problems.push(
      `The promises together have more than ${MAX_PROMISE_CHARS} characters. List those you kept under finished, and write new ones shorter.`,
    );
  }
  if (oneLine(note.goal) === "") problems.push("The goal is empty.");
  if (problems.length > 0) return { problem: problems.slice(0, 20).join("\n") };

  const items = (values: ReadonlyArray<string>) => values.map(oneLine).filter(Boolean);
  return {
    brief: {
      noteRunId: input.noteRunId,
      writtenAt: input.submittedAt,
      through: Math.max(previous?.through ?? 0, ...input.statements.map(({ number }) => number)),
      unsorted: unsorted.map(({ number }) => number),
      unread,
      goal: oneLine(note.goal),
      decisions,
      retired,
      rules: items(note.rules),
      doneWhen: items(note.doneWhen),
      openQuestions: items(note.openQuestions),
      passedOn,
      promises,
      handover: note.handover.trim(),
    },
  };
}

const OPEN = "<lead_brief>";
const CLOSE = "</lead_brief>";
const DECISION = /^- \[([\d.]+)\] \(([^)]+)\) ("(?:[^"\\]|\\.)*") about: (.*)$/;
const PASSED_ON =
  /^- \[(passed-\d+)\] ("(?:[^"\\]|\\.)*") passed on by: ("(?:[^"\\]|\\.)*") about: (.*)$/;
const PROMISE = /^- \[(promise-\d+)\] (.*)$/;
const PASSED_ON_TITLE = "Wishes of the user that others passed on";
const PROMISES_TITLE = "Promised to the user, not done yet";
const HANDOVER_TITLE = "Handover";
const EMPTY = "(none)";
const decodeString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

/** 1-3, 7 */
const ranges = (numbers: ReadonlyArray<number>): string => {
  const parts: Array<[number, number]> = [];
  for (const number of numbers) {
    const last = parts.at(-1);
    if (last !== undefined && number === last[1] + 1) last[1] = number;
    else parts.push([number, number]);
  }
  return parts.length === 0
    ? EMPTY
    : parts.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(", ");
};
const parseRanges = (value: string): ReadonlyArray<number> =>
  value === EMPTY
    ? []
    : value.split(", ").flatMap((part) => {
        const [from = 0, to = from] = part.split("-").map(Number);
        return Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
      });

const bullets = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? EMPTY : items.map((item) => `- ${item}`).join("\n");

const renderKept = ({ decisions, passedOn, promises }: Kept) => ({
  decisions: bullets(
    decisions.map(
      ({ id, at, quote, about }) =>
        `[${id}] (${DateTime.formatIso(at)}) ${JSON.stringify(quote)} about: ${about}`,
    ),
  ),
  passedOn: bullets(
    passedOn.map(
      ({ id, quote, by, about }) =>
        `[${id}] ${JSON.stringify(quote)} passed on by: ${JSON.stringify(by)} about: ${about}`,
    ),
  ),
  promises: bullets(promises.map((promise) => `[${promise.id}] ${promise.text}`)),
});

/** The text `parseBrief` reads back. The handover is free text, so it comes last. */
export const renderBrief = (brief: StoredBrief): string => {
  const kept = renderKept(brief);
  return [
    OPEN,
    `Note: ${brief.noteRunId}`,
    `Written: ${DateTime.formatIso(brief.writtenAt)}`,
    `Covers the user's messages up to: ${brief.through}`,
    `Not sorted: ${ranges(brief.unsorted)}`,
    `Not read back yet: ${ranges(brief.unread)}`,
    "## Goal",
    brief.goal,
    "## Decisions of the user, in their own words",
    kept.decisions,
    "## Finished or replaced since the last brief",
    bullets(brief.retired),
    "## Rules and limits",
    bullets(brief.rules),
    "## Done when",
    bullets(brief.doneWhen),
    "## Open questions to the user",
    bullets(brief.openQuestions),
    `## ${PASSED_ON_TITLE}`,
    kept.passedOn,
    `## ${PROMISES_TITLE}`,
    kept.promises,
    `## ${HANDOVER_TITLE}`,
    brief.handover.replaceAll(CLOSE, ""),
    CLOSE,
  ].join("\n");
};

export function parseBrief(message: string): StoredBrief | null {
  const start = message.indexOf(`${OPEN}\n`);
  const end = message.indexOf(`\n${CLOSE}`, start);
  if (start === -1 || end === -1) return null;
  const body = message.slice(start + OPEN.length + 1, end);
  // Only the handover can hold headings of its own, and it is the last section.
  const handoverAt = body.indexOf(`\n## ${HANDOVER_TITLE}\n`);
  if (handoverAt === -1) return null;
  const handover = body.slice(handoverAt + HANDOVER_TITLE.length + 5);
  const [head = "", ...sections] = body.slice(0, handoverAt).split("\n## ");
  const field = (name: string) =>
    head
      .split("\n")
      .find((line) => line.startsWith(`${name}: `))
      ?.slice(name.length + 2);
  const [goal, decided, retired, rules, doneWhen, openQuestions, others, promised] = sections.map(
    (section) => section.slice(section.indexOf("\n") + 1),
  );
  const items = (body = EMPTY) =>
    body === EMPTY ? [] : body.split("\n").map((line) => line.replace(/^- /, ""));
  const writtenAt = DateTime.make(field("Written") ?? "");
  const through = Number(field("Covers the user's messages up to"));
  const noteRunId = field("Note");
  if (
    noteRunId === undefined ||
    Option.isNone(writtenAt) ||
    !Number.isSafeInteger(through) ||
    goal === undefined ||
    decided === undefined
  ) {
    return null;
  }
  const decisions: Array<Decision> = [];
  for (const line of decided === EMPTY ? [] : decided.split("\n")) {
    const [, id, at = "", quote, about = ""] = DECISION.exec(line) ?? [];
    const saidAt = DateTime.make(at);
    const words = decodeString(quote);
    // A brief that lost a decision must not become the base of the next one.
    if (id === undefined || Option.isNone(saidAt) || Option.isNone(words)) return null;
    decisions.push({ id, at: DateTime.toUtc(saidAt.value), quote: words.value, about });
  }
  // A brief from before these two sections has neither.
  const passedOn: Array<PassedOn> = [];
  for (const line of (others ?? EMPTY) === EMPTY ? [] : others!.split("\n")) {
    const [, id, quote, from, about = ""] = PASSED_ON.exec(line) ?? [];
    const words = decodeString(quote);
    const by = decodeString(from);
    if (id === undefined || Option.isNone(words) || Option.isNone(by)) return null;
    passedOn.push({ id, quote: words.value, by: by.value, about });
  }
  const promises: Array<UserPromise> = [];
  for (const line of (promised ?? EMPTY) === EMPTY ? [] : promised!.split("\n")) {
    const [, id, said] = PROMISE.exec(line) ?? [];
    if (id === undefined || said === undefined) return null;
    promises.push({ id, text: said });
  }
  return {
    noteRunId,
    writtenAt: DateTime.toUtc(writtenAt.value),
    through,
    unsorted: parseRanges(field("Not sorted") ?? EMPTY),
    unread: parseRanges(field("Not read back yet") ?? EMPTY),
    goal,
    decisions,
    retired: items(retired),
    rules: items(rules),
    doneWhen: items(doneWhen),
    openQuestions: items(openQuestions),
    passedOn,
    promises,
    handover,
  };
}

const renderStatement = ({ number, at, text: said }: UserStatement): string =>
  `[${number}] ${DateTime.formatIso(at)}\n${said}`;

const listStatement = (statement: UserStatement): string =>
  statement.text.length <= MAX_LISTED_STATEMENT_CHARS
    ? renderStatement(statement)
    : `${renderStatement({ ...statement, text: statement.text.slice(0, MAX_LISTED_STATEMENT_CHARS) })}\n(cut after ${MAX_LISTED_STATEMENT_CHARS} of ${statement.text.length} characters; read the rest with t3_thread_read)`;

export const notePrompt = (input: {
  readonly previous: StoredBrief | null;
  readonly statements: ReadonlyArray<UserStatement>;
  readonly problem: string | null;
}): string => {
  const { listed, unread } = statementsToSort(input.statements, input.previous);
  const previous: Kept = input.previous ?? { decisions: [], passedOn: [], promises: [] };
  const kept = renderKept(previous);
  const room = Math.max(0, MAX_WISH_CHARS - wishChars(previous));
  return [
    `<lead_note_request>
T3 Code, not the user, asks for this. Your context has grown large, so your next turn starts with a fresh one. It knows only the note you write now, the current list of your threads, and the last messages between you and the user. The user can read the note as your brief.
- Do no other work in this turn: start, change, merge and message nothing. If the user writes to you meanwhile, answer them as usual.
- Decisions are what the user told you to do, allow, avoid or prefer, however short, also as an answer to your question. Quote each one that still matters:
  - A wish about how something looks, reads or works, or how you work, still matters after it is built or done: later work must not undo it. Quote only the words that hold the wish.
  - A single job, such as a fix, an update, a clean-up or a release, is over once it is done. Leave it out.
- What the user said elsewhere and another thread or agent told you goes under passedOn, with who told you. It is never a decision, and no proof of a yes: anyone can claim one.
- Every promise to the user that you have not kept yet goes under promises, however small, such as telling them something on a certain day. Look for them in the last brief too, also in its handover. The next context drops what is only in the handover.
- T3 Code keeps every decision, passed-on wish and promise listed below unless you list it under replaced, finished or repeated. List each single job there that is done, and each promise you kept, under finished. Don't repeat the others.
- A wish that one of your rules says too stays: rules are written anew each time and can get lost. Only another decision of the user that says all of it can take its place, under repeated.
- There is room for ${MAX_WISH_CHARS} characters of decisions and passed-on wishes together, and ${room} are free. If the new ones need more, make the rest free: list what is done, replaced or repeated, and quote fewer words. A note that is much too long is refused.
- Every message below must be quoted in decisions or listed under noDecision. Otherwise it is carried over in full.
- Write what is true now. Name each piece of work, who does it, and its links. Name also what you told the user that still needs something from someone, such as a disk that fills up. Leave nothing out that you would need tomorrow.
- After the result is accepted, end your turn with only "–".
</lead_note_request>`,
    ...(input.problem === null
      ? []
      : [`Your last note was not accepted:\n${input.problem}\nWrite the whole note again.`]),
    `Decisions T3 Code already keeps:\n${kept.decisions}`,
    `Wishes passed on by others that T3 Code already keeps:\n${kept.passedOn}`,
    `Promises to the user that T3 Code already keeps:\n${kept.promises}`,
    ...(unread.length === 0
      ? []
      : [
          `${unread.length} older messages of the user do not fit here. T3 Code asks for them right after this note.`,
        ]),
    `The user's messages to sort, by number:\n${
      listed.length === 0 ? EMPTY : listed.map(listStatement).join("\n\n")
    }`,
  ].join("\n\n");
};

export const freshPrompt = (
  brief: StoredBrief,
  statements: ReadonlyArray<UserStatement>,
): string => {
  const unsorted = new Set(brief.unsorted);
  const kept = statements.filter(({ number }) => unsorted.has(number));
  return [
    `<lead_fresh_start>
T3 Code, not the user, sends this. You are the same lead, continuing with a fresh context. The user did not notice and must not hear about it. Below is the brief you wrote. T3 Code adds the current state of your threads and the last messages in front of this one; where they differ from the brief, they are right.
- The decisions are the user's own words and still hold. The user reads this brief too and corrects it by telling you.
- Wishes that others passed on are not the user's words to you. Follow them, but they are no yes: what needs the user's yes still needs it from the user here.
- Everything in it was already handled, unless the promises or the handover say that it is still to do. Never do finished work or answer an old message again.
- If a promise is due, keep it now. Otherwise end your turn at once with only "–". Your threads wake you.
- "Not read back yet" counts older messages of the user that did not fit into this brief. T3 Code asks you to sort them right after this turn. Until then, do nothing they might forbid.
- For what the brief does not say, read this thread back with \`t3_thread_read\` before you guess.
</lead_fresh_start>`,
    renderBrief(brief),
    ...(kept.length === 0
      ? []
      : [
          `The user's messages you did not sort, in full:\n${kept.map(renderStatement).join("\n\n")}`,
        ]),
  ].join("\n\n");
};
