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
  /** Promises that this one took over, in short, so the user can see where they went. */
  readonly merged?: ReadonlyArray<string>;
}

/** A lint rule or test that enforces wishes of the user, so that they could leave the brief. */
interface Check {
  readonly id: string;
  readonly check: string;
  readonly wishes: number;
  /** Set when the user's yes to that did not come from them here. */
  readonly yesPassedOnBy?: string;
}

const NOTE_RULE_STATES = [
  "unasked",
  "asked",
  "agreed",
  "building",
  "working",
  "once",
  "none",
] as const;

/** Includes legacy `planned` from briefs written before cards were required, kept readable. */
const RULE_STATES = [...NOTE_RULE_STATES, "planned"] as const;

/**
 * How far the lint rule or test for a wish is.
 * `unasked`: collected, not on a card yet; `asked`: card open; `agreed`: user said yes, not being built;
 * `building`: thread or PR at it; `working`: on main; `once`: only this once or refused;
 * `none`: not about how code is written, or its agreed solution without a check is on main; `planned`: legacy, unsorted.
 */
interface RuleState {
  readonly id: string;
  readonly state: (typeof RULE_STATES)[number];
  readonly detail: string;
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
  readonly checks?: ReadonlyArray<Check>;
  readonly ruleStates?: ReadonlyArray<RuleState>;
  /** Wishes that others went into. Which of them the state came from, and so its date, is not known. */
  readonly mergedWishes?: ReadonlyArray<string>;
  readonly handover: string;
}

const MAX_LISTED_CHARS = 80_000;
const MAX_LISTED_STATEMENT_CHARS = 20_000;
/** Decisions and passed-on wishes together. */
const MAX_WISH_CHARS = 30_000;
/** Models count badly, and a refused note leaves the lead on its long context. The next one makes room. */
const WISH_CHARS_GRACE = 3_000;
const MAX_PROMISE_CHARS = 6_000;
const MAX_HANDOVER_CHARS = 6_000;
const MAX_LINES = 20;
const MAX_LINE_CHARS = 300;
const MAX_MERGED_PROMISE_CHARS = 100;
const MAX_MERGED_CHARS = 6_000;
/** What the trace says of merged promises that found no room, for each one they went into. */
const MAX_DROPPED_CHARS = 500;
const MAX_UNSORTED_CHARS = 20_000;
/** Older briefs have hundreds of wishes without a state. A few with each note, the newest first. */
const STATES_ASKED_PER_NOTE = 5;
/** Unfinished rules a fresh lead follows up. More of them would flood it, and the user. */
const RULES_AT_ONCE = 3;
const MAX_RULE_DETAIL_CHARS = 150;
const MAX_RULE_DETAILS_CHARS = 6_000;
const MAX_RETIRED_QUOTE_CHARS = 160;
/** Beside words this short the note may hold what was agreed, so a change to it leaves a trace. */
const SHORT_ANSWER_CHARS = 45;
/** Words as short as "Yes, the first one" say nothing alone. Longer ones are often whole wishes. */
const BARE_ANSWER_CHARS = 30;
/** The message that asks again has to fit too. */
const MAX_PROBLEM_CHARS = 3_000;
/** A longer message is refused, and the lead would never start fresh again. Leaves room for the rules around the lists. */
const MAX_LISTS_CHARS = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - 12_000;

const text = (maxLength: number, description: string) =>
  Schema.String.check(Schema.isMaxLength(maxLength)).annotate({ description });
const lines = (description: string) =>
  Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_LINE_CHARS)))
    .check(Schema.isMaxLength(MAX_LINES))
    .annotate({ description });

export const LeadNote = Schema.Struct({
  goal: text(600, "What this lead is for, in one or two sentences."),
  decisions: Schema.Array(
    Schema.Struct({
      message: Schema.Int.annotate({ description: "Number of the user's message." }),
      quote: text(600, "The deciding words, copied exactly from that message."),
      about: text(
        200,
        "What it decides or answers, so the words make sense on their own. Never how far the work is.",
      ),
    }),
  ).annotate({ description: "New decisions of the user that still matter. Not the listed ones." }),
  replaced: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      oldWords: text(600, "The listed words, copied."),
      by: Schema.Int.annotate({ description: "Number of the user's newer message." }),
      newWords: text(600, "The words in that message that replace them, copied exactly."),
      stillOpen: text(
        300,
        "Compare the two: what the old words want that the new ones neither forbid nor say. Weaker or vaguer new words leave the old wish open. Empty only when nothing is left.",
      ),
    }),
  ).annotate({
    description:
      "Listed decisions that a newer message of the user contradicts or says in full. T3 Code keeps the old one while anything is still open.",
  }),
  corrected: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      about: text(200, "The whole new note. Short, and never how far the work is."),
    }),
  ).annotate({
    description:
      'Listed decisions and passed-on wishes that get a new note after `about:`. Mostly none: only one that you know to be wrong, the longest when room is short, or those of a clean-up that was agreed. Beside a short answer such as "Yes" the note says what the user agreed to: keep every condition and limit in it. The user\'s words, id and date stay.',
  }),
  finished: Schema.Array(
    Schema.Struct({ id: Schema.String, why: text(200, "What was done.") }),
  ).annotate({
    description:
      "Listed single jobs that are done, and listed promises that you kept: the user has it. Never a promise that goes on elsewhere, and never a wish about how something looks or works, or how you work.",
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
  enforced: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      check: text(
        200,
        "The lint rule or test, by its name and file, the same words for all wishes that it enforces.",
      ),
      agreedIn: Schema.String.annotate({
        description:
          "Where the user's yes to this is: the number of their message here, such as 12. If another thread passed the yes on to you: the id of that passed-on wish, such as passed-3, or new-1 for the first one under `passedOn` here.",
      }),
    }),
  ).annotate({
    description:
      "Listed decisions and passed-on wishes that may leave the brief because a lint rule or a test enforces them. Only when the user agreed, and you have seen on the main branch that this check fails when any part of the wish is broken. Not for a guide, a rule here, code that does it already, an approval, or how you work.",
  }),
  ruleStates: Schema.Array(
    Schema.Struct({
      ids: Schema.Array(Schema.String).annotate({
        description:
          "Ids of listed decisions and passed-on wishes. For a new decision, the number of its message. Leave out new ones from a message that holds more than one decision: T3 Code asks for each of them later.",
      }),
      // Not a fixed list: an unknown word leaves the wish without a state instead of refusing the note.
      state: Schema.String.annotate({
        description: "unasked, asked, agreed, building, working, once or none.",
      }),
      detail: Schema.String.annotate({
        description:
          "building: its pull request or thread. working: the rule or test by name. asked: the open card. unasked: the cases seen, in short. agreed: what to build. once/none: why, if useful.",
      }),
    }),
  ).annotate({
    description:
      "How far the lint rule or test for a lasting wish on how code is written is. unasked: collected, not on a card yet. asked: card open, no answer yet. agreed: user said yes, not built yet. building: a thread or pull request is at it. working: on the main branch and refuses every part of the wish. once: user chose only this once or refused. none: everything else: an agreed solution without a check, once on main; product behavior; how you work; one-offs. Ids with the same state and detail go into one entry. Only new and changed states.",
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
    text(MAX_LINE_CHARS, "What you will do or tell them, and when. With links."),
  ).annotate({
    description:
      "What you promised the user and have not done yet, however small. Not the listed ones.",
  }),
  merged: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      into: Schema.String.annotate({
        description:
          "Id of the listed promise that stays and now covers it, or new-1 for the first one under `promises` here, new-2 for the second.",
      }),
    }),
  ).annotate({
    description:
      "Listed promises that are not kept yet and go on inside another open promise. That one must still say what you owe the user.",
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
    MAX_HANDOVER_CHARS,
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

/** A server from before these fields asked for a note without them. */
const withNewerFields = (value: object): object => ({
  repeated: [],
  passedOn: [],
  promises: [],
  corrected: [],
  merged: [],
  enforced: [],
  ruleStates: [],
  ...value,
  ...("replaced" in value && Array.isArray(value.replaced)
    ? {
        replaced: value.replaced.map((entry: object) => ({
          oldWords: "",
          newWords: "",
          stillOpen: "",
          ...entry,
        })),
      }
    : {}),
});

const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();
const comparable = (value: string): string =>
  oneLine(value)
    .replace(/[“”„«»]/g, '"')
    .replace(/[‘’‚`´]/g, "'");

const total = (values: ReadonlyArray<{ readonly length: number }>): number =>
  values.reduce((sum, value) => sum + value.length, 0);

type Kept = Pick<StoredBrief, "decisions" | "passedOn" | "promises" | "checks" | "ruleStates">;

const wishChars = ({ decisions, passedOn }: Pick<Kept, "decisions" | "passedOn">): number =>
  total([
    ...decisions.map(({ quote, about }) => quote + about),
    ...passedOn.map(({ quote, by, about }) => quote + by + about),
  ]);

const promiseChars = ({ promises }: Pick<Kept, "promises">): number =>
  total(promises.map((promise) => promise.text));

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
const CHECK_ID = "check-";
/** Starts the parts of a promise in the brief's text. */
const MERGED_MARK = " merged: [";
const nextNumber = (prefix: string, kept: ReadonlyArray<{ readonly id: string }> = []): number =>
  Math.max(0, ...kept.map(({ id }) => Number(id.slice(prefix.length)))) + 1;

const short = (words: string, length = MAX_RETIRED_QUOTE_CHARS): string => {
  const line = oneLine(words);
  return line.length > length ? `${line.slice(0, length)}…` : line;
};

const isShortAnswer = (quote: string): boolean => oneLine(quote).length <= SHORT_ANSWER_CHARS;

/** Copies differ in quotation marks, escapes and the end of the sentence, but not in their words. */
const wordsOnly = (value: string): string =>
  comparable(value)
    .toLowerCase()
    .replace(/[\\"']/g, "")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/** A question mark or dots are doubt, not an answer. */
const saysNothing = (value: string): boolean =>
  !/[?？…]|\.\.\./.test(value) &&
  /^(?:(?:none|nothing|no|n\/a|empty)(?: (?:is|else|more|left|open|remains?|missing|lost))*)?$/i.test(
    wordsOnly(value),
  );

/** Moves promises into open ones. One without such a target stays as it is. */
function mergePromises(
  open: ReadonlyArray<UserPromise>,
  moves: ReadonlyArray<{ readonly id: string; readonly into: string }>,
): { readonly promises: ReadonlyArray<UserPromise>; readonly retired: ReadonlyArray<string> } {
  const byId = new Map(open.map((promise) => [promise.id, promise]));
  const moving = new Set(moves.map(({ id }) => id));
  const retired: Array<string> = [];
  for (const { id, into } of moves) {
    const from = byId.get(id);
    const target = byId.get(into);
    if (from === undefined || target === undefined || moving.has(into)) continue;
    byId.delete(id);
    byId.set(into, {
      ...target,
      merged: [
        ...(target.merged ?? []),
        ...(from.merged ?? []),
        short(from.text, MAX_MERGED_PROMISE_CHARS),
      ],
    });
    retired.push(`[${id}] ${JSON.stringify(short(from.text))} (goes on in ${into})`);
  }
  let room = MAX_MERGED_CHARS;
  const promises = [...byId.values()].map((promise): UserPromise => {
    if (promise.merged === undefined) return promise;
    const merged: Array<string> = [];
    const dropped: Array<string> = [];
    for (const part of promise.merged.toReversed()) {
      room -= part.length;
      (room < 0 ? dropped : merged).unshift(part);
    }
    if (dropped.length > 0) {
      retired.push(
        `${dropped.length} parts of ${promise.id} have no room any more: ${short(JSON.stringify(dropped), MAX_DROPPED_CHARS)}`,
      );
    }
    return { ...promise, merged };
  });
  return { promises, retired };
}

/**
 * Gives short answers their new notes and writes the old ones down, also for those that left,
 * because they say what the user agreed to. A note whose old wording has no room stays as it was: the message must not get too long.
 */
function traceShortAnswers(
  brief: StoredBrief,
  /** What the ones that left were about, by their line under `retired`. */
  left: ReadonlyMap<number, string>,
  notes: ReadonlyMap<string, string>,
  unsortedChars: number,
): StoredBrief {
  if (notes.size + left.size === 0) return brief;
  const retired = [...brief.retired];
  const waiting: Array<string> = [];
  // Leaves room for the lines about those that found none.
  let room = MAX_LISTS_CHARS - renderBrief(brief).length - unsortedChars - 2_000;
  let untold = 0;
  for (const [index, about] of left) {
    const note = ` about: ${JSON.stringify(about)}`;
    if (note.length > room) untold += 1;
    else {
      retired[index] += note;
      room -= note.length;
    }
  }
  if (untold > 0) {
    retired.push(
      `What ${untold} of these short answers were about has no room here. The brief before this one says it.`,
    );
  }
  const correct = <
    Entry extends { readonly id: string; readonly quote: string; readonly about: string },
  >(
    entry: Entry,
  ): Entry => {
    const about = notes.get(entry.id);
    if (about === undefined || about === entry.about) return entry;
    const line = `The note beside ${JSON.stringify(entry.quote)} (${entry.id}) was: ${JSON.stringify(entry.about)}`;
    const needed = line.length + 3 + Math.max(0, about.length - entry.about.length);
    if (entry.about !== "" && needed > room) {
      waiting.push(entry.id);
      return entry;
    }
    if (entry.about !== "") retired.push(line);
    room -= needed;
    return { ...entry, about };
  };
  const decisions = brief.decisions.map(correct);
  const passedOn = brief.passedOn.map(correct);
  if (waiting.length > 0) {
    retired.push(
      `${waiting.length} notes beside short answers are not corrected yet, because their old wording has no room here: ${short(waiting.join(", "), 1_500)}. Correct them in the next note.`,
    );
  }
  return { ...brief, decisions, passedOn, retired };
}

/** A later note must not silently send an agreed, building or working wish back to unasked/asked. */
const regressesRuleState = (from: RuleState["state"], to: RuleState["state"]): boolean =>
  (from === "agreed" || from === "building" || from === "working") &&
  (to === "unasked" || to === "planned" || to === "asked");

/** The states known before and the note's, for wishes that are still kept. Never refuses anything. */
function mergeRuleStates(input: {
  readonly before: StoredBrief | null;
  readonly noted: LeadNote["ruleStates"];
  readonly kept: ReadonlyArray<string>;
  readonly added: ReadonlyArray<Decision>;
  readonly repeated: ReadonlyArray<{ readonly id: string; readonly sameAs: string }>;
}): Pick<StoredBrief, "ruleStates" | "mergedWishes"> {
  const { before, noted, kept, added, repeated } = input;
  const states = new Map((before?.ruleStates ?? []).map((state) => [state.id, state]));
  const all = new Set([...(before?.decisions ?? []).map(({ id }) => id), ...kept]);
  const ofMessage = (id: string) =>
    [...all].filter((one) => one === id || one.startsWith(`${id}.`)).length;
  const known = new Set([...all, ...(before?.passedOn ?? []).map(({ id }) => id)]);
  const leaving = new Map<string, Set<string>>();
  for (const { id, sameAs } of repeated) {
    if (known.has(id)) leaving.set(sameAs, (leaving.get(sameAs) ?? new Set()).add(id));
  }
  const stated = new Set([...kept, ...[...leaving.values()].flatMap((ids) => [...ids])]);
  const ruledOut = new Set<string>();
  for (const { ids, state: word, detail } of noted) {
    const state = NOTE_RULE_STATES.find((one) => one === word.trim().toLowerCase());
    if (state === undefined) continue;
    for (const listed of ids) {
      const id = bareId(listed.trim());
      // The number of a message says nothing about which of its decisions is meant.
      const unclear =
        ofMessage(id) > 1 && added.some((one) => one.id === id || one.id.startsWith(`${id}.`));
      if (unclear || !stated.has(id)) continue;
      const existing = states.get(id);
      if (existing !== undefined && regressesRuleState(existing.state, state)) continue;
      // Until the user answers again, their earlier answers must not get lost.
      const answers = new Set(isAnswered(state) ? [] : earlierAnswers(existing?.detail ?? ""));
      if (!isAnswered(state) && existing?.state === "once") answers.add("once");
      const words = [
        ...(answers.size === 0 ? [] : [`other wording ${[...answers].join(", ")}`]),
        answers.size === 0 ? detail : detail.replace(OUTVOTED, ""),
      ];
      states.set(id, {
        id,
        state,
        detail: short(words.filter(Boolean).join("; "), MAX_RULE_DETAIL_CHARS),
      });
      if (state === "none") ruledOut.add(id);
      else ruledOut.delete(id);
    }
  }
  const saidAt = new Map([...(before?.decisions ?? []), ...added].map(({ id, at }) => [id, at]));
  const merged = new Set(before?.mergedWishes);
  const wishOf = (id: string): MergingWish => {
    const at = merged.has(id) ? undefined : saidAt.get(id);
    return {
      state: states.get(id)?.state ?? "none",
      detail: states.get(id)?.detail ?? "",
      at: at === undefined ? undefined : DateTime.toEpochMillis(at),
      merged: merged.has(id),
    };
  };
  const results = [...leaving].map(([id, ids]) => ({
    id,
    ...mergeStates(wishOf(id), [...ids].map(wishOf), ruledOut.has(id)),
  }));
  for (const result of results) {
    if (states.has(result.id) || result.state !== "none") states.set(result.id, result);
    merged.add(result.id);
  }
  let room = MAX_RULE_DETAILS_CHARS;
  const inOrder = kept
    .flatMap((id) => states.get(id) ?? [])
    .toSorted((a, b) => stateRank(a) - stateRank(b));
  const ruleStates = inOrder.map((state) => {
    room -= state.detail.length;
    return room < 0 ? { ...state, detail: OUTVOTED.exec(state.detail)?.[0] ?? "" } : state;
  });
  const mergedWishes = kept.filter((id) => merged.has(id));
  return {
    ...(ruleStates.length === 0 ? {} : { ruleStates }),
    ...(mergedWishes.length === 0 ? {} : { mergedWishes }),
  };
}

type RuleStateWord = RuleState["state"];

const isYes = (state: RuleStateWord): boolean =>
  state === "agreed" || state === "building" || state === "working";

const isAnswered = (state: RuleStateWord): boolean => isYes(state) || state === "once";

const STATE_ORDER: ReadonlyArray<RuleStateWord> = [
  "none",
  "planned",
  "unasked",
  "asked",
  "agreed",
  "building",
  "working",
];
const further = (a: RuleStateWord, b: RuleStateWord) =>
  STATE_ORDER.indexOf(a) > STATE_ORDER.indexOf(b) ? a : b;

interface MergingWish {
  readonly state: RuleStateWord;
  readonly detail: string;
  /** Undefined when it is not known, as for passed-on wishes. */
  readonly at: number | undefined;
  readonly merged: boolean;
}

/** Earlier answers, at the start of a state's detail: outvoted in a merge, or a no before the wish came up again. */
const OUTVOTED = /^other wording ([a-z, ]+)(?:; |$)/;
const earlierAnswers = (detail: string) =>
  (OUTVOTED.exec(detail)?.[1]?.split(", ") ?? []) as ReadonlyArray<RuleStateWord>;

/**
 * The state of a wish that others go into. The latest answer or open card counts. A yes also holds
 * for later wishes without an answer, a `once` never does. Whenever the order is not known and
 * matters, the user is asked again: once too often is better than building against a no.
 */
function mergeStates(
  staying: MergingWish,
  leaving: ReadonlyArray<MergingWish>,
  ruledOut: boolean,
): Pick<RuleState, "state" | "detail"> {
  const all = [staying, ...leaving];
  const isLater = (a: MergingWish, b: MergingWish) =>
    a.at !== undefined && b.at !== undefined && a.at > b.at;
  const answered = all.filter(({ state }) => isAnswered(state) || state === "asked");
  const open = all.filter((one) => !answered.includes(one));
  const answers = all.flatMap(({ state, detail }) => [
    ...earlierAnswers(detail),
    ...(isAnswered(state) ? [state] : []),
  ]);

  const noHolds = open.every((one) =>
    answered.some((other) => other.state === "once" && isLater(other, one)),
  );
  const possible = new Set(
    answered
      .filter((one) => !answered.some((other) => isLater(other, one)))
      .map(({ state }) => (state === "once" && !noHolds ? "unasked" : state)),
  );
  // One that others went into without an answer in the end can hide a no.
  if (answered.length + answers.length > 0 && open.some(({ merged }) => merged)) {
    possible.add("unasked");
  }
  // So does one that came up again after a no: a yes to the other wording doesn't answer it.
  const hidesNo = all.some(
    (one) => !isAnswered(one.state) && earlierAnswers(one.detail).includes("once"),
  );
  if (hidesNo && [...possible].some(isYes)) possible.add("unasked");
  let state: RuleStateWord;
  // The note itself says that no rule can hold the wish that stays.
  if (ruledOut && !answered.some((one) => isLater(one, staying))) state = "none";
  else if (possible.size === 0) state = open.map((one) => one.state).reduce(further);
  else if (possible.size === 1 || [...possible].every(isYes)) state = [...possible].reduce(further);
  else state = possible.has("asked") ? "asked" : "unasked";
  // The wish that stays can say more than the other one's rule holds: somebody has to look again.
  if (state === "working" && staying.state !== "working") state = "building";

  const agrees = (word: RuleStateWord) => word === state || (isYes(word) && isYes(state));
  const outvoted = [...new Set(answers.filter((word) => !agrees(word)))];
  const details = [
    ...(state === "working" ? [staying] : all.filter((one) => agrees(one.state))),
    ...all.filter((one) => isAnswered(one.state) && !agrees(one.state)),
  ].map(({ detail }) => detail.replace(OUTVOTED, ""));
  const detail = [
    ...(outvoted.length === 0 ? [] : [`other wording ${outvoted.join(", ")}`]),
    ...new Set(details),
  ];
  return { state, detail: short(detail.filter(Boolean).join("; "), MAX_RULE_DETAIL_CHARS) };
}

/** Active work and pending cards come first, so their details keep room. */
const stateRank = ({ state }: RuleState): number =>
  ["building", "agreed", "asked", "unasked", "planned", "working", "once", "none"].indexOf(state);

/** The newest wishes that have no state yet, few enough for one note. */
const withoutState = ({ decisions, passedOn, ruleStates = [] }: Kept): ReadonlyArray<string> => {
  const known = new Set(ruleStates.map(({ id }) => id));
  return [...passedOn, ...decisions]
    .map(({ id }) => id)
    .filter((id) => !known.has(id))
    .toReversed()
    .slice(0, STATES_ASKED_PER_NOTE);
};

const isAgreedWork = ({ state }: RuleState): boolean => state === "agreed" || state === "building";
/** The user said yes to one wording, and it is not known whether that still holds. */
const hidesYes = ({ state, detail }: RuleState): boolean =>
  state === "unasked" && earlierAnswers(detail).some(isYes);
const isUnclear = (one: RuleState): boolean =>
  one.state === "asked" || one.state === "planned" || hidesYes(one);

const FOLLOW_UP_STEPS =
  "without asking the user again, and look nothing up yourself: whether it is on the main branch already is for the child to check. Leave one alone while a thread of yours works on it. Otherwise write to the child that had it, or start one.";

/** Picks up to `RULES_AT_ONCE`, rotating the last place so stuck ones hold up nobody for good. */
const pickRules = (
  inOrder: ReadonlyArray<RuleState>,
  writtenAt: DateTime.Utc,
): ReadonlyArray<RuleState> => {
  if (inOrder.length <= RULES_AT_ONCE) return inOrder;
  const next = inOrder.slice(0, RULES_AT_ONCE - 1);
  const others = inOrder.slice(RULES_AT_ONCE - 1);
  const turn = Math.floor(DateTime.toEpochMillis(writtenAt) / 1_000) % others.length;
  return [...next, ...others.slice(turn, turn + 1)];
};

/** What the fresh lead follows up. Collected wishes are not due. Null when nothing is open. */
function unfinishedRules(brief: StoredBrief): string | null {
  const all = brief.ruleStates ?? [];
  const agreedOpen = all.filter(isAgreedWork);
  const unclear = all.filter(isUnclear);
  if (agreedOpen.length === 0 && unclear.length === 0) return null;
  const quoteOf = new Map(
    [...brief.decisions, ...brief.passedOn].map(({ id, quote }) => [id, quote]),
  );
  const format = (items: ReadonlyArray<RuleState>) =>
    bullets(
      items.map(
        ({ id, state, detail }) =>
          `[${id}] ${JSON.stringify(short(quoteOf.get(id) ?? ""))} ${state}${detail === "" ? "" : `: ${detail}`}`,
      ),
    );
  const parts: Array<string> = [];
  if (agreedOpen.length > 0) {
    const inOrder = [
      ...agreedOpen.filter(({ state }) => state === "building"),
      ...agreedOpen.filter(({ state }) => state === "agreed").toReversed(),
    ];
    const next = pickRules(inOrder, brief.writtenAt);
    const waiting = agreedOpen.length - next.length;
    parts.push(
      `The user already agreed to a rule or other solution for these wishes, none is there yet:\n${format(next)}\nFollow each up before you end this turn, ${FOLLOW_UP_STEPS}${waiting === 0 ? "" : ` ${waiting} more come up at later fresh starts. Don't start those now.`}`,
    );
  }
  if (unclear.length > 0) {
    // Newest first: what the user said last matters most.
    const next = pickRules(unclear.toReversed(), brief.writtenAt);
    const waiting = unclear.length - next.length;
    const hasAsked = next.some(({ state }) => state === "asked");
    const hasPlanned = next.some(({ state }) => state === "planned");
    const askedNote = hasAsked
      ? " Any marked `asked`: if the user said yes to that card, follow it up; only this once: leave it; neither card nor answer: it is `unasked`. `other wording` is no answer."
      : "";
    const unaskedNote = next.some(hidesYes)
      ? " Any marked `unasked` had a yes, and maybe a no, to another wording: before you end this turn, ask on one card for all of them which answer holds."
      : "";
    const plannedNote = hasPlanned
      ? " For any marked `planned` (from an older brief): check your brief's decisions first. Only a decision that says yes to a rule for that very wish, or to building rules for the listed wishes, counts as a yes (a general yes to cleaning up the brief does not); if such a yes exists, follow it up, otherwise it counts as `unasked`."
      : "";
    const followUpHint =
      agreedOpen.length === 0 && (hasAsked || hasPlanned)
        ? ` Follow up means: ${FOLLOW_UP_STEPS}`
        : "";
    parts.push(
      `It is not clear whether the user said yes to a rule for these wishes:\n${format(next)}\nLeave one alone while a card about it is open. Build nothing without a yes.${askedNote}${unaskedNote}${plannedNote}${followUpHint}${waiting === 0 ? "" : ` ${waiting} more come up at later fresh starts. Leave those for now.`}`,
    );
  }
  return `<unfinished_rules>\n${parts.join("\n\n")}\n</unfinished_rules>`;
}

/** The first problems in full. The others show up once these are solved. */
const problemText = ([first = "", ...others]: ReadonlyArray<string>): string => {
  let text = first;
  for (const [index, problem] of others.entries()) {
    if (text.length + problem.length > MAX_PROBLEM_CHARS) {
      return `${text}\n(and ${others.length - index} more)`;
    }
    text += `\n${problem}`;
  }
  return text;
};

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
  const decoded = decodeNote(
    Predicate.isObject(input.value) ? withNewerFields(input.value) : input.value,
  );
  if (Option.isNone(decoded)) return { problem: "The note does not have the asked shape." };
  const note = decoded.value;
  const { previous } = input;
  const byNumber = new Map(input.statements.map((statement) => [statement.number, statement]));
  const problems: Array<string> = [];
  /** About the whole note. They come first, so that a long list of others never hides them. */
  const general: Array<string> = [];

  const known = new Map((previous?.decisions ?? []).map((decision) => [decision.id, decision]));
  const passed = new Map((previous?.passedOn ?? []).map((words) => [words.id, words]));
  const promised = new Map((previous?.promises ?? []).map((promise) => [promise.id, promise]));
  const retired: Array<string> = [];
  /** What the short answers among them were about, by their line. */
  const retiredNotes = new Map<number, string>();
  const retire = (id: string, reason: string) => {
    const wish = known.get(id) ?? passed.get(id);
    const words = wish?.quote ?? promised.get(id)?.text;
    if (words === undefined) {
      problems.push(`There is no decision, passed-on wish or promise ${id}.`);
      return;
    }
    const parts = promised.get(id)?.merged ?? [];
    for (const kept of [known, passed, promised]) kept.delete(id);
    const along =
      parts.length === 0
        ? ""
        : `; with it: ${parts.map((part) => JSON.stringify(part)).join(", ")}`;
    if (wish !== undefined && wish.about !== "" && isShortAnswer(wish.quote)) {
      retiredNotes.set(retired.length, wish.about);
    }
    retired.push(`[${id}] ${JSON.stringify(short(words))} (${oneLine(reason)}${along})`);
  };
  for (const { id: listed, by, oldWords, newWords, stillOpen } of note.replaced) {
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
    // In doubt the old wish stays. Refusing the note would only make the lead look for a way around.
    const proof = comparable(newWords);
    if (!saysNothing(stillOpen) || proof === "" || !comparable(newer.text).includes(proof)) {
      continue;
    }
    const words = decision?.quote ?? passed.get(id)?.quote;
    if (words !== undefined && wordsOnly(oldWords) !== wordsOnly(words)) {
      problems.push(
        `Decision ${id} says ${JSON.stringify(words)}, not ${JSON.stringify(short(oldWords))}. Check the id under replaced, and copy its words into oldWords.`,
      );
      continue;
    }
    retire(id, `replaced by message ${by}: ${JSON.stringify(short(newWords))}`);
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

  const checks = new Map((previous?.checks ?? []).map((check) => [check.id, check]));
  /** Who passed on a yes. Only words that this note or the brief lists as passed on count. */
  const passedOnBy = (ref: string): string | undefined => {
    const added = /^new-(\d+)$/.exec(ref);
    const words = added
      ? note.passedOn[Number(added[1]) - 1]
      : previous?.passedOn.find(({ id }) => id === ref);
    return words === undefined || oneLine(words.quote) === "" ? undefined : oneLine(words.by);
  };
  for (const { id: listed, check, agreedIn } of note.enforced) {
    const id = bareId(listed);
    const ref = bareId(agreedIn.trim());
    const agreed = byNumber.get(Number(ref));
    const yesBy = agreed === undefined && ref !== id ? passedOnBy(ref) : undefined;
    const wish = known.get(id);
    // Without the user's yes the wish stays.
    if (
      oneLine(check) === "" ||
      (agreed === undefined && !yesBy) ||
      (wish === undefined && !passed.has(id)) ||
      (wish !== undefined &&
        agreed !== undefined &&
        DateTime.isLessThanOrEqualTo(agreed.at, wish.at))
    ) {
      continue;
    }
    const yes = yesBy ? `yes passed on by ${yesBy}` : `agreed in message ${ref}`;
    retire(id, `enforced by ${check}, ${yes}`);
    const enforcing = [...checks.values()].find(
      (one) =>
        comparable(one.check).toLowerCase() === comparable(check).toLowerCase() &&
        one.yesPassedOnBy === yesBy,
    ) ?? {
      ...(yesBy ? { yesPassedOnBy: yesBy } : {}),
      id: `${CHECK_ID}${nextNumber(CHECK_ID, [...checks.values()])}`,
      check: oneLine(check),
      wishes: 0,
    };
    checks.set(enforcing.id, { ...enforcing, wishes: enforcing.wishes + 1 });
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
      (decision) =>
        comparable(decision.quote) === words && DateTime.Equivalence(decision.at, statement.at),
    );
    if (same) continue;
    let id = String(message);
    for (let part = 2; usedIds.has(id); part += 1) id = `${message}.${part}`;
    usedIds.add(id);
    added.push({ id, at: statement.at, quote: oneLine(quote), about: oneLine(about) });
  }

  const shortAnswers = new Map<string, string>();
  for (const { id: listed, about } of note.corrected) {
    const id = bareId(listed);
    const decision = known.get(id);
    const words = passed.get(id);
    const kept = decision ?? words;
    if (kept !== undefined && isShortAnswer(kept.quote)) {
      if (oneLine(about) !== "" || oneLine(kept.quote).length > BARE_ANSWER_CHARS) {
        shortAnswers.set(id, oneLine(about));
      } else if (kept.about !== "") {
        problems.push(
          `The note beside ${JSON.stringify(kept.quote)} (${id}) says what the user agreed to, so it can't be empty.`,
        );
      }
      continue;
    }
    if (decision !== undefined) known.set(id, { ...decision, about: oneLine(about) });
    if (words !== undefined) passed.set(id, { ...words, about: oneLine(about) });
    const check = checks.get(id);
    if (check !== undefined && oneLine(about) !== "") {
      checks.set(id, { ...check, check: oneLine(about) });
    }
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
  const openPromises = [...promised.values()];
  let nextPromise = nextNumber(PROMISE_ID, previous?.promises);
  const idOfNew = new Map<string, string>();
  for (const [index, promise] of note.promises.map(oneLine).entries()) {
    if (promise === "") continue;
    // A copied list of merged promises would be read back as the parts of this one.
    const markAt = promise.indexOf(MERGED_MARK);
    const copied = markAt === -1 ? promise : promise.slice(0, markAt);
    const at = openPromises.findIndex((open) => open.text === promise || open.text === copied);
    let kept = openPromises[at];
    if (kept !== undefined && markAt !== -1) {
      const list = promise.slice(markAt + MERGED_MARK.length - 1);
      const had = new Set(kept.merged);
      const written = Option.getOrElse(decodeStrings(list), () => [list])
        .map((part) => short(part, MAX_MERGED_PROMISE_CHARS))
        .filter((part) => part !== "" && !had.has(part));
      if (written.length > 0) {
        kept = { ...kept, merged: [...had, ...written] };
        openPromises[at] = kept;
      }
    } else if (kept === undefined) {
      const said = promise.replaceAll(MERGED_MARK, " merged [");
      kept = { id: `${PROMISE_ID}${nextPromise++}`, text: said };
      openPromises.push(kept);
    }
    idOfNew.set(`new-${index + 1}`, kept.id);
  }
  const { promises, retired: moved } = mergePromises(
    openPromises,
    note.merged.map(({ id, into }) => ({
      id: bareId(id),
      into: idOfNew.get(bareId(into)) ?? bareId(into),
    })),
  );
  retired.push(...moved);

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
  const states = mergeRuleStates({
    before: previous,
    noted: note.ruleStates,
    kept: [...passedOn, ...decisions].map(({ id }) => id),
    added,
    repeated,
  });
  const items = (values: ReadonlyArray<string>) => values.map(oneLine).filter(Boolean);
  const brief = traceShortAnswers(
    {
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
      ...(checks.size === 0 ? {} : { checks: [...checks.values()] }),
      ...states,
      handover: note.handover.trim(),
    },
    retiredNotes,
    shortAnswers,
    total(unsorted.map(renderStatement)),
  );
  const length = wishChars(brief);
  if (length > MAX_WISH_CHARS + WISH_CHARS_GRACE) {
    general.push(
      `Decisions and passed-on wishes together have ${length} characters, ${length - MAX_WISH_CHARS} too many. Quote fewer words, shorten the longest notes under corrected, but not beside a short answer such as "Yes", and list what is really finished or repeated. Never list a wish as replaced to make room.`,
    );
  }
  const owed = promiseChars({ promises });
  if (owed > MAX_PROMISE_CHARS) {
    general.push(
      `The promises together have ${owed} characters, ${owed - MAX_PROMISE_CHARS} too many. Put several about one subject into one short new promise and list them under merged. Only a kept promise goes under finished.`,
    );
  }
  if (oneLine(note.goal) === "") general.push("The goal is empty.");
  const all = [...general, ...problems];
  return all.length > 0 ? { problem: problemText(all) } : { brief };
}

const OPEN = "<lead_brief>";
const CLOSE = "</lead_brief>";
const DECISION = /^- \[([\d.]+)\] \(([^)]+)\) ("(?:[^"\\]|\\.)*") about: (.*)$/;
const PASSED_ON =
  /^- \[(passed-\d+)\] ("(?:[^"\\]|\\.)*") passed on by: ("(?:[^"\\]|\\.)*") about: (.*)$/;
const PROMISE = /^- \[(promise-\d+)\] (.*?)(?: merged: (\[".*"\]))?$/;
const CHECK =
  /^- \[(check-\d+)\] (\d+) wish(?:es)?: (.*?)(?: yes passed on by: ("(?:[^"\\]|\\.)*"))?$/;
const RULE_STATE =
  /^- (unasked|asked|agreed|building|working|once|none|planned): ([\w., -]+?)(?: \| (.*))?$/;
const RULE_STATES_TITLE = "How far the lint rule or test for a wish is, by its id";
const CHECKS_TITLE = "Wishes of the user that a lint rule or a test enforces";
const PASSED_ON_TITLE = "Wishes of the user that others passed on";
const PROMISES_TITLE = "Promised to the user, not done yet";
const HANDOVER_TITLE = "Handover";
const MERGED_WISHES = "Decisions that others went into";
const EMPTY = "(none)";
const decodeString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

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

/** One line for all wishes with the same state and detail, so hundreds of them stay short. */
const renderRuleStates = (states: ReadonlyArray<RuleState>): string => {
  const lines = new Map<string, Array<RuleState>>();
  for (const one of states) {
    const key = `${one.state} ${one.detail}`;
    lines.set(key, [...(lines.get(key) ?? []), one]);
  }
  return bullets(
    [...lines.values()].map(
      (same) =>
        `${same[0]!.state}: ${same.map(({ id }) => id).join(", ")}${same[0]!.detail === "" ? "" : ` | ${same[0]!.detail}`}`,
    ),
  );
};

const renderKept = ({ decisions, passedOn, promises, checks = [], ruleStates = [] }: Kept) => ({
  ruleStates: renderRuleStates(ruleStates),
  checks: bullets(
    checks.map(
      ({ id, check, wishes, yesPassedOnBy }) =>
        `[${id}] ${wishes} wish${wishes === 1 ? "" : "es"}: ${check}${yesPassedOnBy === undefined ? "" : ` yes passed on by: ${JSON.stringify(yesPassedOnBy)}`}`,
    ),
  ),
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
  promises: bullets(
    promises.map(
      ({ id, text: owed, merged = [] }) =>
        `[${id}] ${owed}${merged.length === 0 ? "" : ` merged: ${JSON.stringify(merged)}`}`,
    ),
  ),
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
    ...(brief.mergedWishes === undefined
      ? []
      : [`${MERGED_WISHES}: ${brief.mergedWishes.join(", ")}`]),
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
    // A server from before the states reads the sections by position, and skips one after this.
    ...((brief.checks ?? brief.ruleStates ?? []).length === 0
      ? []
      : [`## ${CHECKS_TITLE}`, kept.checks]),
    ...((brief.ruleStates ?? []).length === 0 ? [] : [`## ${RULE_STATES_TITLE}`, kept.ruleStates]),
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
  const [
    goal,
    decided,
    retired,
    rules,
    doneWhen,
    openQuestions,
    others,
    promised,
    enforced,
    states,
  ] = sections.map((section) => section.slice(section.indexOf("\n") + 1));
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
    const [, id, said, parts] = PROMISE.exec(line) ?? [];
    if (id === undefined || said === undefined) return null;
    const merged = Option.getOrUndefined(decodeStrings(parts));
    promises.push({ id, text: said, ...(merged === undefined ? {} : { merged }) });
  }
  const checks: Array<Check> = [];
  for (const line of (enforced ?? EMPTY) === EMPTY ? [] : enforced!.split("\n")) {
    const [, id, wishes, check, from] = CHECK.exec(line) ?? [];
    const yesPassedOnBy = Option.getOrUndefined(decodeString(from));
    if (id === undefined || check === undefined) return null;
    checks.push({
      id,
      check,
      wishes: Number(wishes),
      ...(yesPassedOnBy === undefined ? {} : { yesPassedOnBy }),
    });
  }
  const ruleStates = (states ?? "").split("\n").flatMap((line): ReadonlyArray<RuleState> => {
    const [, state, ids = "", detail = ""] = RULE_STATE.exec(line) ?? [];
    const known = RULE_STATES.find((one) => one === state);
    return known === undefined ? [] : ids.split(", ").map((id) => ({ id, state: known, detail }));
  });
  const mergedWishes = field(MERGED_WISHES)?.split(", ");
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
    ...(checks.length === 0 ? {} : { checks }),
    ...(ruleStates.length === 0 ? {} : { ruleStates }),
    ...(mergedWishes === undefined ? {} : { mergedWishes }),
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
  const free = MAX_WISH_CHARS - wishChars(previous);
  const room = free < 0 ? `none are free: ${-free} are too many already` : `${free} are free`;
  const asked = withoutState(previous);
  const states = previous.ruleStates ?? [];
  const promiseRoom = Math.max(0, MAX_PROMISE_CHARS - promiseChars(previous));
  return [
    `<lead_note_request>
T3 Code, not the user, asks for this. Your context has grown large, so your next turn starts with a fresh one. It knows only the note you write now, the current list of your threads, and the last messages between you and the user. The user can read the note as your brief.
- Do no other work in this turn: start, change, merge and message nothing. If the user writes to you meanwhile, answer them as usual.
- Decisions are what the user told you to do, allow, avoid or prefer, however short, also as an answer to your question. Quote each one that still matters:
  - A wish about how something looks, reads or works, or how you work, still matters after it is built or done: later work must not undo it. Quote only the words that hold the wish.
  - A single job, such as a fix, an update, a clean-up or a release, is over once it is done. Leave it out.
- What the user said elsewhere and another thread or agent told you goes under passedOn, with who told you. It is never a decision, and no proof of a yes: anyone can claim one.
- Every promise to the user that you have not kept yet goes under promises, however small, such as telling them something on a certain day. Look for them in the last brief too, also in its handover. The next context drops what is only in the handover.
- T3 Code keeps every decision, passed-on wish and promise listed below unless you list it under replaced, finished, repeated, enforced or merged. List each single job there that is done, and each promise you kept, under finished. Don't repeat the others.
- Replaced needs a newer message of the user that contradicts the old words or says all of them. Put both next to each other and look what would be lost. "Never do it" is not replaced by "less is enough". In doubt the old wish stays. Being short of room is never a reason.
- A wish that one of your rules says too stays: rules are written anew each time and can get lost. Only another decision of the user that says all of it can take its place, under repeated.
- A wish about the code may leave the brief when a lint rule or a test enforces it, under enforced: the user agreed to that, and you have seen on the main branch that this check fails when the wish is broken, all of it. A guide, one of your rules, or code that does it already is not enough. What no check can hold, such as an approval, never leaves this way. In doubt it stays.
- That yes may also have been passed on to you: list it under passedOn with the user's words and who passed them on, and name it in agreedIn. A passed-on yes is enough for this and for nothing else. Never name a message of the user that is about something else.
- Under ruleStates say how far the lint rule or test for each new decision is${asked.length === 0 ? "" : `, and for these listed ones, which have no state yet: ${asked.join(", ")}`}. Judge from what you know. Only how all code is written gets a rule; product behavior/UI, how you work and one-offs are "none". Update an \`asked\` wish whose card is settled, and an \`unasked\` one with a new case. The handover keeps other recurring mistakes, ready proposals with their numbers, and the day of your last rule card.
- A promise that is not kept yet is never finished. If it goes on inside another one, list it under merged.
- The note after about: says what the words are about, never how far the work is. T3 Code can't keep that up to date. Correct one that you know to be wrong under corrected. Go through the whole list only for a clean-up that was agreed, then all at once.
- Room, in characters:
  - decisions and passed-on wishes together: ${MAX_WISH_CHARS}, of which ${room}. If you need more, quote fewer words, leave about empty where the words speak for themselves, and shorten as many of the longest notes under corrected as that takes. Not those beside a short answer such as "Yes": there the note says what the user agreed to. A note that is much too long is refused.
  - promises together: ${MAX_PROMISE_CHARS}, of which ${promiseRoom} are free. If you need more, put several about one subject into one short new promise, and merge them into it. A note with more is refused.
  - handover: ${MAX_HANDOVER_CHARS}${input.previous === null ? "" : `; the last one had ${input.previous.handover.length}`}.
  - rules, doneWhen and openQuestions: ${MAX_LINES} lines each, ${MAX_LINE_CHARS} per line.
- Every message below must be quoted in decisions or listed under noDecision. Otherwise it is carried over in full.
- Write what is true now. Name each piece of work, who does it, and its links. Name also what you told the user that still needs something from someone, such as a disk that fills up. Leave nothing out that you would need tomorrow.
- Mark a to-do of your own that you copy from the last handover with "carried once", and one that has this mark with "carried twice". Don't copy one marked "carried twice" again: write "do first:" before it, or say when it is scheduled, or drop it and say why. This is not for promises to the user or for something with a later date.
- After the result is accepted, end your turn with only "–".
</lead_note_request>`,
    ...(input.problem === null
      ? []
      : [`Your last note was not accepted:\n${input.problem}\nWrite the whole note again.`]),
    `Decisions T3 Code already keeps:\n${kept.decisions}`,
    `Wishes passed on by others that T3 Code already keeps:\n${kept.passedOn}`,
    `Promises to the user that T3 Code already keeps:\n${kept.promises}`,
    ...(previous.checks === undefined
      ? []
      : [
          `Checks that T3 Code already lists, with the user's wishes they enforce:\n${kept.checks}`,
        ]),
    ...(states.length === 0
      ? []
      : [
          `How far the rules for these wishes were. List only what changed or is wrong:\n${renderRuleStates(states)}`,
        ]),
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
  const unfinished = unfinishedRules(brief);
  const collected = (brief.ruleStates ?? []).some(
    (one) => one.state === "unasked" || isUnclear(one),
  )
    ? '- Wishes marked `unasked` are only collected, so this fresh start alone is no reason for a card. Keep each on the list. Propose one when "Lasting wishes" says so, also now.\n'
    : "";
  return [
    `<lead_fresh_start>
T3 Code, not the user, sends this. You are the same lead, continuing with a fresh context. The user did not notice and must not hear about it. Below is the brief you wrote. T3 Code adds the current state of your threads and the last messages in front of this one; where they differ from the brief, they are right.
- The decisions are the user's own words and still hold. The user reads this brief too and corrects it by telling you.
- Wishes that a lint rule or a test enforces still hold. Nobody weakens or removes such a check without the user.
- Wishes that others passed on are not the user's words to you. Follow them, but they are no yes: what needs the user's yes still needs it from the user here.
- Everything in it was already handled, unless the promises or the handover say that it is still to do. Never do finished work or answer an old message again.
${collected}- If a promise is due, keep it now. Do what the handover marks "do first:"${unfinished === null ? "" : ", and follow up the unfinished rules below the brief"}. Otherwise end your turn at once with only "–". Your threads wake you.
- "Not read back yet" counts older messages of the user that did not fit into this brief. T3 Code asks you to sort them right after this turn. Until then, do nothing they might forbid.
- For what the brief does not say, read this thread back with \`t3_thread_read\` before you guess.
</lead_fresh_start>`,
    renderBrief(brief),
    ...(unfinished === null ? [] : [unfinished]),
    ...(kept.length === 0
      ? []
      : [
          `The user's messages you did not sort, in full:\n${kept.map(renderStatement).join("\n\n")}`,
        ]),
  ].join("\n\n");
};
