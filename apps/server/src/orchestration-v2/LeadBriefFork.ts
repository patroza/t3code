/**
 * Fork: the brief a lead carries into a fresh context. The lead writes it, but T3 Code owns the
 * user's decisions: the lead can add, replace or finish one, never leave one out. The brief lives
 * as text in the message that starts the fresh context, so it needs no table of its own.
 */
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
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
  readonly handover: string;
}

const MAX_LISTED_CHARS = 80_000;
const MAX_LISTED_STATEMENT_CHARS = 20_000;
const MAX_DECISION_CHARS = 20_000;
const MAX_UNSORTED_CHARS = 20_000;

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
    Schema.Struct({ id: Schema.String, why: text(200, "What was done, or what says it already.") }),
  ).annotate({
    description:
      "Listed single jobs that are done, and decisions that another decision or a rule here already says. Never the only record of a wish about how something looks or works.",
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
    "What your next context must know beyond that: the state of each piece, who does it, what you promised or warned of that is still open, what comes next, with full links.",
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

const decisionChars = (decisions: ReadonlyArray<Pick<Decision, "quote" | "about">>): number =>
  total(decisions.map(({ quote, about }) => quote + about));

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
  let room = MAX_LISTED_CHARS;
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
  const decoded = decodeNote(input.value);
  if (Option.isNone(decoded)) return { problem: "The note does not have the asked shape." };
  const note = decoded.value;
  const { previous } = input;
  const byNumber = new Map(input.statements.map((statement) => [statement.number, statement]));
  const problems: Array<string> = [];

  const known = new Map((previous?.decisions ?? []).map((decision) => [decision.id, decision]));
  const retired: Array<string> = [];
  const retire = (id: string, reason: string) => {
    const decision = known.get(id);
    if (decision === undefined) {
      problems.push(`There is no decision ${id}.`);
      return;
    }
    known.delete(id);
    retired.push(`${JSON.stringify(decision.quote)} (${oneLine(reason)})`);
  };
  for (const { id, by } of note.replaced) {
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
  for (const { id, why } of note.finished) {
    if (oneLine(why) === "") problems.push(`Say what was done for decision ${id}.`);
    else retire(id, `finished: ${why}`);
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

  const { listed, unread } = statementsToSort(input.statements, previous);
  const without = new Set(note.noDecision);
  const unsorted = listed.filter(({ number }) => !quoted.has(number) && !without.has(number));
  const decisions = [...known.values(), ...added];
  if (total(unsorted.map((statement) => statement.text)) > MAX_UNSORTED_CHARS) {
    problems.push(
      `Too many messages are not sorted: ${unsorted.map(({ number }) => number).join(", ")}. Quote their decisions or list them under noDecision.`,
    );
  }
  const length = decisionChars(decisions);
  if (length > MAX_DECISION_CHARS) {
    problems.push(
      `All decisions together have ${length} characters, ${length - MAX_DECISION_CHARS} too many. List more of the kept ones under finished or replaced.`,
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
      handover: note.handover.trim(),
    },
  };
}

const OPEN = "<lead_brief>";
const CLOSE = "</lead_brief>";
const DECISION = /^- \[([\d.]+)\] \(([^)]+)\) ("(?:[^"\\]|\\.)*") about: (.*)$/;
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

/** The text `parseBrief` reads back. The handover is free text, so it comes last. */
export const renderBrief = (brief: StoredBrief): string =>
  [
    OPEN,
    `Note: ${brief.noteRunId}`,
    `Written: ${DateTime.formatIso(brief.writtenAt)}`,
    `Covers the user's messages up to: ${brief.through}`,
    `Not sorted: ${ranges(brief.unsorted)}`,
    `Not read back yet: ${ranges(brief.unread)}`,
    "## Goal",
    brief.goal,
    "## Decisions of the user, in their own words",
    bullets(
      brief.decisions.map(
        ({ id, at, quote, about }) =>
          `[${id}] (${DateTime.formatIso(at)}) ${JSON.stringify(quote)} about: ${about}`,
      ),
    ),
    "## Finished or replaced since the last brief",
    bullets(brief.retired),
    "## Rules and limits",
    bullets(brief.rules),
    "## Done when",
    bullets(brief.doneWhen),
    "## Open questions to the user",
    bullets(brief.openQuestions),
    "## Handover",
    brief.handover.replaceAll(CLOSE, ""),
    CLOSE,
  ].join("\n");

export function parseBrief(message: string): StoredBrief | null {
  const start = message.indexOf(`${OPEN}\n`);
  const end = message.indexOf(`\n${CLOSE}`, start);
  if (start === -1 || end === -1) return null;
  const [head = "", ...sections] = message.slice(start + OPEN.length + 1, end).split("\n## ");
  const field = (name: string) =>
    head
      .split("\n")
      .find((line) => line.startsWith(`${name}: `))
      ?.slice(name.length + 2);
  // Only the handover can hold headings of its own, and it is the last section.
  const bodies = [...sections.slice(0, 6), sections.slice(6).join("\n## ")].map((section) =>
    section.slice(section.indexOf("\n") + 1),
  );
  const [goal, decided, retired, rules, doneWhen, openQuestions, handover] = bodies;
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
    decided === undefined ||
    handover === undefined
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
  const decisions = input.previous?.decisions ?? [];
  const room = MAX_DECISION_CHARS - decisionChars(decisions);
  return [
    `<lead_note_request>
T3 Code, not the user, asks for this. Your context has grown large, so your next turn starts with a fresh one. It knows only the note you write now, the current list of your threads, and the last messages between you and the user. The user can read the note as your brief.
- Do no other work in this turn: start, change, merge and message nothing. If the user writes to you meanwhile, answer them as usual.
- Decisions are what the user told you to do, allow, avoid or prefer, however short, also as an answer to your question. Quote each one that still matters:
  - A wish about how something looks, reads or works, or how you work, still matters after it is built or done: later work must not undo it. Quote only the words that hold the wish.
  - A single job, such as a fix, an update, a clean-up or a release, is over once it is done. Leave it out.
- T3 Code keeps every decision listed below unless you list it under replaced or finished. List each single job there that is done under finished. Don't repeat the others.
- There is room for ${MAX_DECISION_CHARS} characters of decisions, quote and about together, and ${room} are free. If the new ones need more, make the rest free: list what is done, replaced, or said by another decision or rule. A note that is too long is refused.
- Every message below must be quoted in decisions or listed under noDecision. Otherwise it is carried over in full.
- Write what is true now. Name each piece of work, who does it, and its links. Name also what you told the user that still needs something from someone, such as a disk that fills up. Leave nothing out that you would need tomorrow.
- After the result is accepted, end your turn with only "–".
</lead_note_request>`,
    ...(input.problem === null
      ? []
      : [`Your last note was not accepted:\n${input.problem}\nWrite the whole note again.`]),
    `Decisions T3 Code already keeps:\n${bullets(
      decisions.map(
        ({ id, at, quote, about }) =>
          `[${id}] (${DateTime.formatIso(at)}) ${JSON.stringify(quote)} about: ${about}`,
      ),
    )}`,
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
- Everything in it was already handled, unless the handover says that it is still to do. Never do finished work or answer an old message again.
- If something you promised is still to do, do it now. Otherwise end your turn at once with only "–". Your threads wake you.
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
