import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import * as DateTime from "effect/DateTime";
import { formatSnoozeTellMessage, snoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import {
  freshPrompt,
  type LeadNote,
  mergeNote,
  notePrompt,
  parseBrief,
  renderBrief,
  type StoredBrief,
} from "./LeadBriefFork.ts";
import {
  contextIsStillEmpty,
  latestBrief,
  noticesSince,
  saidToUser,
  userStatements,
} from "./LeadBriefStoreFork.ts";

const at = (minute: number) =>
  DateTime.toUtc(DateTime.makeUnsafe(`2026-12-24T18:${String(minute).padStart(2, "0")}:00.000Z`));
const said = (number: number, text: string) => ({ number, at: at(number), text });

const NOTE: LeadNote = {
  goal: "Launch checkout.",
  decisions: [],
  replaced: [],
  finished: [],
  repeated: [],
  passedOn: [],
  promises: [],
  corrected: [],
  merged: [],
  enforced: [],
  ruleStates: [],
  noDecision: [],
  rules: [],
  doneWhen: [],
  openQuestions: [],
  handover: "",
};

const WORDS: Readonly<Record<string, string>> = {
  "3": 'Say \\"free\\", not “gratis”.',
  "3.2": "yes",
  "passed-2": "at least 'one' each",
};
const replacedBy = (id: string, by: number, newWords = "make it", stillOpen = "") => ({
  replaced: [{ id, by, oldWords: WORDS[id] ?? "", newWords, stillOpen }],
});

const PREVIOUS: StoredBrief = {
  noteRunId: "run:1",
  writtenAt: at(5),
  through: 5,
  unsorted: [4],
  unread: [1, 2],
  goal: "Launch checkout.",
  decisions: [
    { id: "3", at: at(3), quote: 'say "free", not\\ "gratis"', about: "the wording" },
    { id: "3.2", at: at(3), quote: "yes", about: "" },
  ],
  retired: [],
  rules: ["Never touch production", "Ask before a refund"],
  doneWhen: [],
  openQuestions: [],
  passedOn: [
    { id: "passed-2", quote: 'at least "one" each', by: 'Thread "A", 26 Dec', about: "processors" },
  ],
  promises: [
    {
      id: "promise-3",
      text: "Tell them on Monday: more folders",
      merged: ['Say "done" for [a]', "Show it"],
    },
  ],
  handover: "## Pieces\n- Coupon: thread A\n\n## Next\n(none)",
};

const merge = (note: Partial<LeadNote>, previous: StoredBrief | null = PREVIOUS) =>
  mergeNote({
    value: { ...NOTE, ...note },
    noteRunId: "run:2",
    submittedAt: at(20),
    statements: [
      said(1, "Hi"),
      said(2, "Start"),
      said(3, 'Please say "free", not\\ "gratis". yes'),
      said(4, "Make it blue"),
      said(6, "No:  make it\n“green”"),
    ],
    previous,
  });

it("reads back exactly the brief it wrote, whatever the texts hold", () => {
  assert.deepEqual(parseBrief(`before\n\n${renderBrief(PREVIOUS)}\n\nafter`), PREVIOUS);
  // A damaged brief is no base for the next one, or its decisions would be gone for good.
  assert.isNull(parseBrief(renderBrief(PREVIOUS).replace("- [3] (", "- [3 (")));
});

it("keeps every decision and message the note does not account for", () => {
  const merged = merge({
    decisions: [{ message: 6, quote: 'make it "green"', about: "the button" }],
  });
  assert.isTrue("brief" in merged);
  if (!("brief" in merged)) return;
  assert.deepEqual(
    merged.brief.decisions.map(({ id }) => id),
    ["3", "3.2", "6"],
  );
  assert.deepEqual(merged.brief.unsorted, [1, 2, 4]);
  assert.equal(merged.brief.through, 6);
});

it.each([
  ["words the user never wrote", { decisions: [{ message: 6, quote: "make it red", about: "" }] }],
  ["words from another message", { decisions: [{ message: 4, quote: "green", about: "" }] }],
  ["a decision replaced by an older message", replacedBy("3", 2)],
  ["a decision it does not have", { finished: [{ id: "9", why: "done" }] }],
  ["a decision finished without a reason", { finished: [{ id: "3", why: " " }] }],
] satisfies ReadonlyArray<readonly [string, Partial<LeadNote>]>)("refuses %s", (_, note) => {
  assert.isTrue("problem" in merge(note));
});

it("says how much room is left for decisions before the note is written", () => {
  const long = (length: number): StoredBrief => ({
    ...PREVIOUS,
    decisions: [{ id: "3", at: at(3), quote: "x".repeat(length), about: "" }],
    passedOn: [],
    promises: [],
  });
  const prompt = notePrompt({
    previous: long(29_990),
    statements: [said(6, "Make it green")],
    problem: null,
  });
  assert.include(prompt, "10 are free");
  const over = notePrompt({ previous: long(30_500), statements: [], problem: null });
  assert.include(over, "500 are too many already");
  assert.include(prompt, `the last one had ${PREVIOUS.handover.length}`);
  const note = { decisions: [{ message: 6, quote: "“green”", about: "the button" }] };
  assert.isTrue("brief" in merge(note, long(29_000)));
  // A little too long is no reason to keep the lead on its long context.
  assert.isTrue("brief" in merge(note, long(29_990)));
  const refused = merge(note, long(32_990));
  assert.include("problem" in refused ? refused.problem : "", "too many");
});

it("keeps passed-on wishes and promises until the note says why they end, apart from decisions", () => {
  const merged = merge({
    passedOn: [{ quote: "Use half each", by: "Thread B", about: "" }],
    promises: ["Show them the table"],
  });
  assert.isTrue("brief" in merged);
  if (!("brief" in merged)) return;
  const { brief } = merged;
  assert.deepEqual(
    [...brief.passedOn, ...brief.promises].map(({ id }) => id),
    ["passed-2", "passed-3", "promise-3", "promise-4"],
  );
  assert.deepEqual(
    brief.decisions.map(({ id }) => id),
    ["3", "3.2"],
  );
  assert.deepEqual(parseBrief(renderBrief(brief)), brief);

  const ended = merge({
    ...replacedBy("passed-2", 6),
    finished: [{ id: "[promise-3]", why: "told them" }],
  });
  assert.deepEqual("brief" in ended ? [ended.brief.passedOn, ended.brief.promises] : null, [
    [],
    [],
  ]);
  assert.isTrue("problem" in merge({ passedOn: [{ quote: "Delete it", by: " ", about: "" }] }));
});

it("keeps a wish while its replacement leaves something open or was never said", () => {
  for (const doubt of [
    replacedBy("3", 6, "make it", "Whether it is free"),
    replacedBy("3", 6, "make it", "夜間は送らない"),
    replacedBy("3", 6, "make it", "No mails at night"),
    replacedBy("3", 6, "make it", "?"),
    replacedBy("3", 6, "make it", "Nothing?"),
    replacedBy("3", 6, "make it", "…"),
    replacedBy("3", 6, "make it", "none..."),
    replacedBy("3", 6, "make it red"),
    replacedBy("3", 6, ""),
  ]) {
    const merged = merge(doubt);
    assert.deepEqual("brief" in merged ? merged.brief.decisions : null, PREVIOUS.decisions);
  }
});

it.each(["", "None", "nothing.", "Nothing is left open.", "N/A", "–"])(
  "takes %j for nothing left open",
  (stillOpen) => {
    const merged = merge(replacedBy("3", 6, "make it", stillOpen));
    assert.deepEqual("brief" in merged ? merged.brief.decisions.map(({ id }) => id) : null, [
      "3.2",
    ]);
  },
);

it("refuses a replacement whose old words belong to another decision", () => {
  const [mixedUp] = replacedBy("3", 6).replaced;
  for (const oldWords of ["yes", ""]) {
    const merged = merge({ replaced: [{ ...mixedUp!, oldWords }] });
    assert.include("problem" in merged ? merged.problem : "", "Check the id");
    // The wish stays anyway while something is open, so its words don't matter.
    const open = merge({ replaced: [{ ...mixedUp!, oldWords, stillOpen: "the price" }] });
    assert.isTrue("brief" in open);
  }
});

it("shows a wish in full when its old words were wrong, so that they can be copied", () => {
  const quote = `${"Never send mails at night, ".repeat(12)}not even one`;
  const long: StoredBrief = {
    ...PREVIOUS,
    decisions: [{ id: "3", at: at(3), quote, about: "" }],
  };
  const refused = merge(replacedBy("3", 6), long);
  assert.include("problem" in refused ? refused.problem : "", JSON.stringify(quote));
  const [copied] = replacedBy("3", 6).replaced;
  assert.isTrue("brief" in merge({ replaced: [{ ...copied!, oldWords: quote }] }, long));
});

it("says which short answer left, and what it was about", () => {
  const two: StoredBrief = {
    ...PREVIOUS,
    decisions: [
      { id: "3", at: at(3), quote: "Yes", about: "Card: delete the old pictures" },
      { id: "3.2", at: at(3), quote: "Yes", about: "Card: may open the archive" },
    ],
  };
  const [mixedUp] = replacedBy("3.2", 6).replaced;
  const merged = merge({ replaced: [{ ...mixedUp!, oldWords: "Yes" }] }, two);
  assert.deepEqual("brief" in merged ? merged.brief.retired : null, [
    '[3.2] "Yes" (replaced by message 6: "make it") about: "Card: may open the archive"',
  ]);
});

const AGREED = "may open the archive, read only, only on Mondays, never the invoices";
const YES: StoredBrief = {
  ...PREVIOUS,
  decisions: [{ id: "3.2", at: at(3), quote: "yes", about: AGREED }],
};

it("never lets go of what a short answer agreed to without a trace", () => {
  const correct = (about: string, id = "3.2") => merge({ corrected: [{ id, about }] }, YES);
  const emptied = correct(" ");
  assert.include("problem" in emptied ? emptied.problem : "", "can't be empty");
  assert.isTrue("problem" in correct("", "passed-2"));
  const cut = correct("Archive");
  if (!("brief" in cut)) throw new Error(cut.problem);
  assert.equal(cut.brief.decisions[0]?.about, "Archive");
  assert.deepEqual(cut.brief.retired, [`The note beside "yes" (3.2) was: "${AGREED}"`]);
  assert.deepEqual(parseBrief(renderBrief(cut.brief)), cut.brief);
  // The same note again is no change.
  const same = correct(AGREED);
  assert.deepEqual("brief" in same ? same.brief.retired : null, []);
});

it("keeps a trace of every changed note beside up to 45 characters, also of an emptied one", () => {
  const correct = (length: number, about: string) => {
    const quote = "y".repeat(length);
    const decisions = [{ id: "3.2", at: at(3), quote, about: AGREED }];
    const merged = merge({ corrected: [{ id: "3.2", about }] }, { ...YES, decisions });
    return "brief" in merged
      ? [merged.brief.decisions[0]!.about, merged.brief.retired.length]
      : null;
  };
  assert.deepEqual(
    [correct(30, ""), correct(31, ""), correct(45, ""), correct(45, "Archive"), correct(46, "")],
    [null, ["", 1], ["", 1], ["Archive", 1], ["", 0]],
  );
});

it("names the promises that end together with the one they went into", () => {
  const merged = merge({ finished: [{ id: "promise-3", why: "told them" }] });
  assert.deepEqual("brief" in merged ? merged.brief.retired : null, [
    '[promise-3] "Tell them on Monday: more folders" (finished: told them; with it: "Say \\"done\\" for [a]", "Show it")',
  ]);
});

it("reads a promise back whole when its text holds a copied list of parts", () => {
  const promises = (text: string) => {
    const merged = merge({
      promises: [text],
      merged: [{ id: "promise-3", into: "new-1" }],
    });
    if (!("brief" in merged)) throw new Error(merged.problem);
    assert.deepEqual(parseBrief(renderBrief(merged.brief)), merged.brief);
    return merged.brief.promises;
  };
  assert.deepEqual(promises('Tell them all merged: ["Send it"]'), [
    {
      id: "promise-4",
      text: 'Tell them all merged ["Send it"]',
      merged: [...PREVIOUS.promises[0]!.merged!, PREVIOUS.promises[0]!.text],
    },
  ]);
  // A kept promise copied with its parts is that promise.
  assert.deepEqual(
    promises('Tell them on Monday: more folders merged: ["Show it"]'),
    PREVIOUS.promises,
  );
  // What the lead added to it by hand stays, also in a list that can't be read.
  for (const [list, added] of [
    ['["Show it", "Send the times"]', "Send the times"],
    ["[Send the times]", "[Send the times]"],
  ] as const) {
    assert.deepEqual(promises(`Tell them on Monday: more folders merged: ${list}`), [
      {
        ...PREVIOUS.promises[0]!,
        merged: [...PREVIOUS.promises[0]!.merged!, added],
      },
    ]);
  }
});

it("corrects many short answers in a nearly full brief without refusing it or making it too long", () => {
  const answers = (count: number, quote: string, about: string): StoredBrief => ({
    ...PREVIOUS,
    unsorted: [],
    unread: [],
    through: 400,
    decisions: Array.from({ length: count }, (_, index) => ({
      id: String(index + 1),
      at: at(1),
      quote,
      about,
    })),
  });
  const full = {
    rules: Array.from({ length: 20 }, () => "r".repeat(300)),
    doneWhen: Array.from({ length: 20 }, () => "d".repeat(300)),
    openQuestions: Array.from({ length: 20 }, () => "q".repeat(300)),
    handover: "h".repeat(6_000),
  };
  // Four messages the note does not sort, which are carried over in full.
  const statements = Array.from({ length: 404 }, (_, index) => ({
    number: index + 1,
    at: at(1),
    text: index < 400 ? "yes" : "w".repeat(4_900),
  }));
  for (const [count, corrected, quote] of [
    [160, 60, "yes"],
    [160, 60, "y".repeat(45)],
    [300, 300, "yes"],
    [300, 300, "y".repeat(45)],
  ] as const) {
    const previous = answers(count, quote, "a".repeat(Math.floor(32_000 / count) - quote.length));
    const merged = mergeNote({
      value: {
        ...NOTE,
        ...full,
        corrected: Array.from({ length: corrected }, (_, index) => ({
          id: String(index + 1),
          about: "b".repeat(Math.min(80, previous.decisions[0]!.about.length)),
        })),
      },
      noteRunId: "run:2",
      submittedAt: at(20),
      statements,
      previous,
    });
    if (!("brief" in merged)) throw new Error(merged.problem);
    const { brief } = merged;
    assert.isBelow(freshPrompt(brief, statements).length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    const changed = brief.decisions.filter(({ about }) => about.startsWith("b")).length;
    const traced = brief.retired.filter((line) => line.startsWith("The note beside")).length;
    assert.equal(changed, traced);
    if (corrected === 60) assert.equal(changed, 60);
    else assert.include(brief.retired.at(-1), `${300 - changed} notes beside short answers`);

    // The same answers leave. What they were about is told as far as there is room.
    const ended = mergeNote({
      value: {
        ...NOTE,
        ...full,
        finished: Array.from({ length: corrected }, (_, index) => ({
          id: String(index + 1),
          why: "live",
        })),
      },
      noteRunId: "run:2",
      submittedAt: at(20),
      statements,
      previous,
    });
    if (!("brief" in ended)) throw new Error(ended.problem);
    assert.isBelow(freshPrompt(ended.brief, statements).length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    const told = ended.brief.retired.filter((line) => line.includes(' about: "a')).length;
    if (told < corrected) {
      assert.include(ended.brief.retired.at(-1), `What ${corrected - told} of these`);
    }
    if (corrected === 60) assert.equal(told, 60);
  }
});

it("lists a decision once, also when a note quotes it again", () => {
  const merged = merge({ decisions: [{ message: 3, quote: "yes", about: "again" }] });
  assert.deepEqual("brief" in merged ? merged.brief.decisions : null, PREVIOUS.decisions);
});

it("moves a promise into an open one, where the user still sees it", () => {
  const two = {
    ...PREVIOUS,
    promises: [...PREVIOUS.promises, { id: "promise-4", text: "Send the times" }],
  };
  const promises = (note: Partial<LeadNote>) => {
    const merged = merge(note, two);
    if (!("brief" in merged)) throw new Error(merged.problem);
    assert.deepEqual(parseBrief(renderBrief(merged.brief)), merged.brief);
    return merged.brief.promises;
  };
  const parts = ['Say "done" for [a]', "Show it"];
  assert.deepEqual(
    promises({
      promises: ["Tell them everything on Monday"],
      merged: [
        { id: "promise-3", into: "new-1" },
        { id: "[promise-4]", into: "new-1" },
      ],
    }),
    [
      {
        id: "promise-5",
        text: "Tell them everything on Monday",
        merged: [...parts, "Tell them on Monday: more folders", "Send the times"],
      },
    ],
  );
  // Without an open one to go into, it stays.
  for (const merged of [
    [{ id: "promise-4", into: "promise-9" }],
    [{ id: "promise-4", into: "new-1" }],
    [
      { id: "promise-3", into: "promise-4" },
      { id: "promise-4", into: "promise-3" },
    ],
  ]) {
    assert.deepEqual(promises({ merged }), two.promises);
  }
  assert.deepEqual(
    promises({
      finished: [{ id: "promise-3", why: "told them" }],
      merged: [{ id: "promise-4", into: "promise-3" }],
    }),
    two.promises.slice(1),
  );
});

it("corrects what a decision is about and leaves the user's words alone", () => {
  const merged = merge({
    corrected: [
      { id: "3", about: "the price" },
      { id: "passed-2", about: "size" },
    ],
  });
  assert.isTrue("brief" in merged);
  if (!("brief" in merged)) return;
  const [first, ...rest] = PREVIOUS.decisions;
  assert.deepEqual(merged.brief.decisions, [{ ...first!, about: "the price" }, ...rest]);
  assert.equal(merged.brief.passedOn[0]?.about, "size");
  assert.lengthOf(merged.brief.retired, 2);
});

it("lets a wish go to a check only with the user's later yes, and never forgets the check", () => {
  const enforce = (
    id: string,
    agreedIn: number | string,
    check = "rule no-odd-prices, lint/prices.ts",
  ) => ({
    enforced: [{ id, check, agreedIn: String(agreedIn) }],
  });
  for (const note of [
    enforce("3", 2),
    enforce("3", 9),
    enforce("3", 6, " "),
    enforce("promise-3", 6),
    // No yes that anybody passed on, or one that is the wish itself.
    enforce("3", "passed-9"),
    enforce("3", "new-1"),
    enforce("3", "somebody said yes"),
    enforce("passed-2", "passed-2"),
  ]) {
    const merged = merge(note);
    if (!("brief" in merged)) throw new Error(merged.problem);
    assert.deepEqual(merged.brief.decisions, PREVIOUS.decisions);
    assert.deepEqual(merged.brief.promises, PREVIOUS.promises);
    assert.isUndefined(merged.brief.checks);
  }
  let brief = PREVIOUS;
  for (const note of [
    enforce("3", 6),
    enforce("passed-2", 6, "Rule no-odd-prices,  lint/prices.ts"),
    {},
  ]) {
    const merged = merge(note, brief);
    if (!("brief" in merged)) throw new Error(merged.problem);
    brief = merged.brief;
    assert.deepEqual(parseBrief(renderBrief(brief)), brief);
  }
  assert.deepEqual(brief.checks, [
    { id: "check-1", check: "rule no-odd-prices, lint/prices.ts", wishes: 2 },
  ]);

  // A yes that another thread passed on counts here, and stays marked as such.
  const by = 'Release lead "A", 26 Dec';
  const first = merge(
    {
      ...enforce("3.2", "new-1"),
      passedOn: [
        {
          quote: "Yes, let the check do it",
          by,
          about: "Whether the lint rule may replace the wish",
        },
      ],
    },
    brief,
  );
  if (!("brief" in first)) throw new Error(first.problem);
  const yes = first.brief.passedOn[0]!.id;
  const again = { ...first.brief, decisions: PREVIOUS.decisions.slice(0, 1) };
  const second = merge(enforce("3", `[${yes}]`), again);
  if (!("brief" in second)) throw new Error(second.problem);
  assert.deepEqual(second.brief.checks?.[1], {
    id: "check-2",
    check: "rule no-odd-prices, lint/prices.ts",
    wishes: 2,
    yesPassedOnBy: by,
  });
  assert.deepEqual(second.brief.checks?.[0], brief.checks?.[0]);
  assert.include(second.brief.retired.join(), `yes passed on by ${by}`);
  assert.deepEqual(parseBrief(renderBrief(second.brief)), second.brief);
  assert.deepEqual(
    [...brief.decisions, ...brief.passedOn].map(({ id }) => id),
    ["3.2"],
  );
  const renamed = merge({ corrected: [{ id: "check-1", about: "prices.test.ts" }] }, brief);
  assert.equal("brief" in renamed ? renamed.brief.checks?.[0]?.check : null, "prices.test.ts");
});

const askedIn = (previous: StoredBrief) =>
  /have no state yet: ([^.]*(?:\.\d[^.]*)*)\./.exec(
    notePrompt({ previous, statements: [], problem: null }),
  )?.[1] ?? null;
const statesOf = ({ ruleStates = [] }: StoredBrief) =>
  ruleStates.map(({ id, state }) => `${id} ${state}`);
const briefOf = (note: Partial<LeadNote>, previous: StoredBrief = PREVIOUS): StoredBrief => {
  const merged = merge(note, previous);
  if (!("brief" in merged)) throw new Error(merged.problem);
  assert.deepEqual(parseBrief(renderBrief(merged.brief)), merged.brief);
  return merged.brief;
};

it("keeps how far the rule for a wish is, and asks only for what has no state", () => {
  assert.equal(askedIn(PREVIOUS), "3.2, 3, passed-2");
  const first = briefOf({
    decisions: [{ message: 6, quote: "green", about: "" }],
    ruleStates: [
      { ids: ["[3]", "9", "promise-3"], state: "unasked", detail: "no word gratis" },
      { ids: ["3.2", "passed-2"], state: "None ", detail: "" },
      { ids: ["6"], state: "building", detail: "acme/app#7" },
    ],
  });
  assert.deepEqual(statesOf(first), ["6 building", "3 unasked", "passed-2 none", "3.2 none"]);
  assert.isNull(askedIn(first));
  const prompt = notePrompt({ previous: first, statements: [], problem: null });
  assert.include(prompt, "- building: 6 | acme/app#7");
  // One set by mistake can be seen and corrected.
  assert.include(prompt, "- none: passed-2, 3.2");
  // A later state counts, an unknown word changes nothing, and a wish that left takes its state along.
  const next = briefOf(
    {
      ruleStates: [
        { ids: ["6"], state: "working", detail: "rule all-green" },
        { ids: ["3.2"], state: "asked", detail: "card ask-user:1" },
        { ids: ["passed-2"], state: "done", detail: "" },
      ],
      finished: [{ id: "3", why: "live" }],
    },
    first,
  );
  assert.deepEqual(statesOf(next), ["3.2 asked", "6 working", "passed-2 none"]);
});

it("blocks regressing agreed, building, and working while allowing explicit asked and once transitions", () => {
  const initial = briefOf({
    decisions: [{ message: 6, quote: "green", about: "" }],
    ruleStates: [
      { ids: ["3"], state: "agreed", detail: "rule gratis" },
      { ids: ["3.2"], state: "once", detail: "only for this page" },
      { ids: ["passed-2"], state: "asked", detail: "card ask-user:2" },
      { ids: ["6"], state: "building", detail: "acme/app#7" },
    ],
  });
  // Omitting them keeps every state.
  assert.deepEqual(statesOf(briefOf({}, initial)), [
    "6 building",
    "3 agreed",
    "passed-2 asked",
    "3.2 once",
  ]);
  // Reporting an earlier state for agreed/building/working is ignored,
  // while asked -> unasked and once -> unasked/asked are allowed when explicit.
  const regressed = briefOf(
    {
      ruleStates: [
        { ids: ["3", "6"], state: "unasked", detail: "" },
        { ids: ["3", "6"], state: "asked", detail: "" },
        { ids: ["passed-2"], state: "unasked", detail: "card withdrawn" },
        { ids: ["3.2"], state: "asked", detail: "re-asked" },
      ],
    },
    initial,
  );
  assert.deepEqual(statesOf(regressed), [
    "6 building",
    "3 agreed",
    "3.2 asked",
    "passed-2 unasked",
  ]);
  // once -> unasked is also allowed explicitly, while working stays protected.
  const withWorking = briefOf(
    {
      ruleStates: [
        { ids: ["6"], state: "working", detail: "rule-x" },
        { ids: ["3.2"], state: "once", detail: "only once" },
      ],
    },
    regressed,
  );
  const explicitOnceBack = briefOf(
    {
      ruleStates: [
        { ids: ["6"], state: "asked", detail: "" },
        { ids: ["3.2"], state: "unasked", detail: "user repeated strongly" },
      ],
    },
    withWorking,
  );
  assert.deepEqual(statesOf(explicitOnceBack), [
    "3 agreed",
    "passed-2 unasked",
    "3.2 unasked",
    "6 working",
  ]);
  // Moving forward or explicitly changing mind (once -> agreed, agreed -> once) still works.
  const moved = briefOf(
    {
      ruleStates: [
        { ids: ["passed-2"], state: "agreed", detail: "user said yes" },
        { ids: ["3"], state: "once", detail: "user changed mind" },
        { ids: ["3.2"], state: "agreed", detail: "now wants a rule" },
      ],
    },
    explicitOnceBack,
  );
  assert.deepEqual(statesOf(moved), ["passed-2 agreed", "3.2 agreed", "6 working", "3 once"]);
});

it("keeps legacy planned briefs readable and asks the lead to sort them on fresh start", () => {
  const legacy: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [
      { id: "3", state: "planned", detail: "no word gratis" },
      { id: "3.2", state: "none", detail: "" },
    ],
  };
  assert.deepEqual(parseBrief(renderBrief(legacy)), legacy);
  const fresh = freshPrompt(legacy, []);
  assert.include(fresh, "no reason for a card");
  assert.include(fresh, "Leave one alone while a card about it is open.");
  assert.include(fresh, "marked `planned`");
  assert.include(fresh, "general yes to cleaning up the brief does not");
  assert.include(fresh, "Follow up means: without asking the user again");
  assert.include(fresh, "planned: no word gratis");
  // A later note can sort legacy planned into agreed, unasked, once or none.
  const sorted = briefOf({ ruleStates: [{ ids: ["3"], state: "agreed", detail: "yes" }] }, legacy);
  assert.deepEqual(statesOf(sorted), ["3 agreed", "3.2 none"]);
});

it("keeps fresh start silent for once/working, checks asked, only keeps unasked on the list, and follows up agreed", () => {
  const quiet: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [
      { id: "3.2", state: "once", detail: "" },
      { id: "passed-2", state: "working", detail: "rule x" },
    ],
  };
  assert.notInclude(freshPrompt(quiet, []), "unfinished_rules");

  const askedOnly: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [{ id: "3", state: "asked", detail: "card open" }],
  };
  const askedFresh = freshPrompt(askedOnly, []);
  assert.include(askedFresh, "Leave one alone while a card about it is open.");
  assert.include(askedFresh, "marked `asked`");
  assert.include(askedFresh, "Follow up means: without asking the user again");
  assert.include(askedFresh, "no reason for a card");

  const unaskedOnly: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [
      { id: "3", state: "unasked", detail: "rule a" },
      { id: "3.2", state: "unasked", detail: "rule b" },
    ],
  };
  const unaskedFresh = freshPrompt(unaskedOnly, []);
  assert.include(unaskedFresh, "no reason for a card");
  assert.include(unaskedFresh, "- unasked: 3 | rule a\n- unasked: 3.2 | rule b");
  assert.notInclude(unaskedFresh, "unfinished");

  const agreedOnly: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [{ id: "3", state: "agreed", detail: "rule a" }],
  };
  const agreedFresh = freshPrompt(agreedOnly, []);
  assert.include(agreedFresh, "already agreed");
  assert.include(agreedFresh, "without asking the user again");
  assert.notInclude(agreedFresh, "no reason for a card");
});

it("takes no state from the number of a message that holds several decisions", () => {
  const two = briefOf({
    decisions: [
      { message: 6, quote: "No", about: "" },
      { message: 6, quote: "green", about: "" },
    ],
    ruleStates: [
      { ids: ["6"], state: "unasked", detail: "" },
      { ids: ["6"], state: "none", detail: "" },
    ],
  });
  assert.deepEqual(statesOf(two), []);
  assert.equal(askedIn(two), "6.2, 6, 3.2, 3, passed-2");
  const each = briefOf(
    {
      ruleStates: [
        { ids: ["6"], state: "unasked", detail: "" },
        { ids: ["6.2"], state: "none", detail: "" },
      ],
    },
    two,
  );
  assert.deepEqual(statesOf(each), ["6 unasked", "6.2 none"]);
  // The same when an earlier note already kept one of that message.
  const later = briefOf({
    decisions: [{ message: 3, quote: "Please", about: "" }],
    ruleStates: [{ ids: ["3"], state: "unasked", detail: "" }],
  });
  assert.deepEqual(statesOf(later), []);
});

it("hands the state of a wish to the one that says it too", () => {
  const states = (ruleStates: StoredBrief["ruleStates"], note: Partial<LeadNote> = {}) =>
    briefOf(
      { repeated: [{ id: "3.2", sameAs: "3" }], ...note },
      { ...PREVIOUS, ruleStates: ruleStates! },
    ).ruleStates;
  const building = { id: "3.2", state: "building" as const, detail: "acme/app#7" };
  const taken = [{ ...building, id: "3" }];
  assert.deepEqual(states([building]), taken);
  assert.deepEqual(states([building, { id: "3", state: "none", detail: "" }]), taken);
  assert.deepEqual(states([building, { id: "3", state: "building", detail: "acme/app#8" }]), [
    { id: "3", state: "building", detail: "acme/app#8; acme/app#7" },
  ]);
  // The rule may hold only a part of what the other wish says.
  assert.deepEqual(states([{ ...building, state: "working" }]), taken);
  const working = { id: "3", state: "working" as const, detail: "rule b" };
  assert.deepEqual(states([building, working]), [working]);
  // The other wish may say more, so somebody has to look at it.
  assert.isUndefined(states([{ id: "3.2", state: "none", detail: "" }]));
  // What the note says itself counts.
  const noted = { ruleStates: [{ ids: ["3"], state: "none", detail: "" }] };
  assert.deepEqual(states([building], noted), [
    { id: "3", state: "none", detail: "other wording building; acme/app#7" },
  ]);
});

it("lets the newer wish's answer count when two become one, whichever stays", () => {
  type State = NonNullable<StoredBrief["ruleStates"]>[number]["state"];
  const merged = (
    first: State | null,
    second: State | null,
    dated: boolean,
    stays: "3" | "3.2",
    inNote: boolean,
  ) => {
    const leaves = stays === "3" ? "3.2" : "3";
    const all = [
      ...(first === null ? [] : [{ id: "3", state: first, detail: "" }]),
      ...(second === null ? [] : [{ id: "3.2", state: second, detail: "" }]),
    ];
    const moved = inNote ? all.filter(({ id }) => id === leaves) : [];
    const { ruleStates = [] } = briefOf(
      {
        repeated: [{ id: leaves, sameAs: stays }],
        ruleStates: moved.map(({ id, state }) => ({ ids: [id], state, detail: "" })),
      },
      {
        ...PREVIOUS,
        decisions: PREVIOUS.decisions.map((one) =>
          dated && one.id === "3.2" ? { ...one, at: at(4) } : one,
        ),
        ruleStates: all.filter((one) => !moved.includes(one)),
      },
    );
    return ruleStates[0]?.state ?? null;
  };
  // Older, newer, the result, and the result when both come from one message.
  const rows: ReadonlyArray<readonly [State | null, State | null, State, State]> = [
    ["once", "agreed", "agreed", "unasked"],
    ["once", "building", "building", "unasked"],
    ["agreed", "once", "once", "unasked"],
    ["building", "once", "once", "unasked"],
    [null, "once", "once", "unasked"],
    ["once", null, "unasked", "unasked"],
    ["once", "unasked", "unasked", "unasked"],
    ["once", "asked", "asked", "asked"],
    ["asked", "once", "once", "asked"],
    ["agreed", "asked", "asked", "asked"],
    ["asked", "agreed", "agreed", "asked"],
    ["agreed", null, "agreed", "agreed"],
    ["building", "unasked", "building", "building"],
  ];
  for (const [older, newer, dated, unclear] of rows) {
    for (const stays of ["3", "3.2"] as const) {
      for (const inNote of [false, true]) {
        const label = `${older} then ${newer}, ${stays} stays, in the note: ${inNote}`;
        assert.equal(merged(older, newer, true, stays, inNote), dated, label);
        assert.equal(merged(older, newer, false, stays, inNote), unclear, label);
      }
    }
  }
});

it("never lets a merge of several wishes build against the latest no, also across notes", () => {
  type State = NonNullable<StoredBrief["ruleStates"]>[number]["state"];
  /** Wishes 1, 2 and 3 in the order of their days. Each step is one note: "2>1" puts 2 into 1. */
  const after = (
    states: ReadonlyArray<State | null>,
    days: readonly [number, number, number],
    ...notes: ReadonlyArray<ReadonlyArray<string>>
  ) => {
    const three = manyWishes(3);
    const start: StoredBrief = {
      ...three,
      decisions: three.decisions.map((one, index) => ({ ...one, at: at(days[index]!) })),
      ruleStates: states.flatMap((state, index) =>
        state === null ? [] : [{ id: String(index + 1), state, detail: "" }],
      ),
    };
    const end = notes.reduce(
      (brief, moves) =>
        briefOf(
          { repeated: moves.map((move) => ({ id: move[0]!, sameAs: move[2]! })) },
          parseBrief(renderBrief(brief))!,
        ),
      start,
    );
    return (end.ruleStates ?? []).map(({ state, detail }) => [state, detail].join(" | "));
  };
  const asks = (words: string) => [`unasked | other wording ${words}`];
  // One message: the first two alone would only ask, and the yes must not win over that.
  assert.deepEqual(
    after(["once", null, "agreed"], [1, 1, 1], ["2>1", "3>1"]),
    asks("once, agreed"),
  );
  assert.deepEqual(
    after(["agreed", "once", null], [1, 2, 3], ["1>3", "2>3"]),
    asks("agreed, once"),
  );
  assert.deepEqual(after(["agreed", "once", "agreed"], [1, 2, 3], ["3>1", "2>1"]), [
    "agreed | other wording once",
  ]);
  // The day of an answer taken over in an earlier note is not known any more.
  assert.deepEqual(
    after([null, "agreed", "once"], [1, 2, 3], ["3>1"], ["2>1"]),
    asks("once, agreed"),
  );
  assert.deepEqual(
    after([null, "agreed", "once"], [1, 2, 3], ["3>1"], ["1>2"]),
    asks("agreed, once"),
  );
  assert.deepEqual(after([null, "once", null], [1, 2, 3], ["3>1"], ["2>1"]), asks("once"));
  assert.deepEqual(
    after(["agreed", "once", null], [1, 2, 3], ["2>3"], ["1>3"]),
    asks("once, agreed"),
  );
});

const manyWishes = (
  count: number,
  state?: "planned" | "unasked" | "agreed" | "building",
): StoredBrief => {
  const decisions = Array.from({ length: count }, (_, index) => ({
    id: String(index + 1),
    at: at(1),
    quote: `wish ${index + 1}`,
    about: "",
  }));
  return {
    ...PREVIOUS,
    unsorted: [],
    unread: [],
    passedOn: [],
    decisions,
    ...(state === undefined
      ? {}
      : { ruleStates: decisions.map(({ id }) => ({ id, state, detail: `rule ${id}` })) }),
  };
};

it("spreads hundreds of old wishes over the notes, and never refuses one for a missing state", () => {
  let brief = manyWishes(300);
  assert.deepEqual(parseBrief(renderBrief(brief)), brief);
  const prompt = notePrompt({ previous: brief, statements: [], problem: null });
  assert.match(prompt, /no state yet: 300, 299, 298, 297, 296\./);
  const skipped = merge({}, brief);
  assert.isTrue("brief" in skipped);
  const all = brief.decisions.map(({ id }) => id);
  const marked = merge({ ruleStates: [{ ids: all, state: "none", detail: "" }] }, brief);
  if (!("brief" in marked)) throw new Error(marked.problem);
  brief = marked.brief;
  assert.notInclude(notePrompt({ previous: brief, statements: [], problem: null }), "no state yet");
  assert.notInclude(freshPrompt(brief, []), "unfinished");
  // All of them take one short line.
  assert.isBelow(renderBrief(brief).length - renderBrief(manyWishes(300)).length, 1_800);
});

it("gives a fresh lead a few unfinished rules at a time, those being built first", () => {
  const listed = (brief: StoredBrief) =>
    [...freshPrompt(brief, []).matchAll(/"wish (\d+)" (?:agreed|building): rule/g)].map(([, id]) =>
      Number(id),
    );
  const agreed = manyWishes(40, "agreed");
  assert.deepEqual(listed(agreed).slice(0, 2), [40, 39]);
  assert.lengthOf(listed(agreed), 3);
  assert.include(freshPrompt(agreed, []), "37 more come up at later");
  assert.deepEqual(listed(manyWishes(1, "agreed")), [1]);
  assert.deepEqual(listed(manyWishes(2, "agreed")), [2, 1]);
  const few = manyWishes(5, "agreed");
  const ruleStates = few.ruleStates!.map((one) =>
    one.id === "1" ? { ...one, state: "building" as const } : one,
  );
  assert.deepEqual(listed({ ...few, ruleStates }).slice(0, 2), [1, 5]);
});

it("asks which answer holds when a yes and a no became one wish", () => {
  const fresh = (detail: string) =>
    freshPrompt({ ...PREVIOUS, ruleStates: [{ id: "3", state: "unasked", detail }] }, []);
  const both = fresh("other wording once, agreed; rule a");
  assert.include(both, "unasked: other wording once, agreed; rule a");
  assert.include(both, "ask on one card for all of them which answer holds");
  // A no alone loses nothing while the wish is only collected.
  assert.notInclude(fresh("other wording once"), "unfinished");
});

it("keeps earlier answers when a note adds a case, until the user answers again", () => {
  const before: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [{ id: "3", state: "unasked", detail: "other wording once, agreed; rule a" }],
  };
  const noted = (state: string, detail: string, previous = before) =>
    briefOf({ ruleStates: [{ ids: ["3"], state, detail }] }, previous);
  const detailOf = (brief: StoredBrief) => brief.ruleStates?.[0]?.detail;
  assert.equal(detailOf(noted("unasked", "seen twice")), "other wording once, agreed; seen twice");
  assert.equal(detailOf(noted("unasked", "")), "other wording once, agreed");
  const asked = noted("asked", "other wording once, agreed; card open");
  assert.equal(detailOf(asked), "other wording once, agreed; card open");
  assert.equal(detailOf(noted("agreed", "rule b", asked)), "rule b");

  const refused: StoredBrief = {
    ...PREVIOUS,
    ruleStates: [{ id: "3", state: "once", detail: "one page only" }],
  };
  const back = noted("unasked", "seen again", refused);
  assert.deepEqual(back.ruleStates, [
    { id: "3", state: "unasked", detail: "other wording once; seen again" },
  ]);
  // The no alone is no reason to ask again.
  assert.notInclude(freshPrompt(back, []), "unfinished");
  // A yes to another wording does not win over it.
  const joined = briefOf(
    { repeated: [{ id: "3.2", sameAs: "3" }] },
    { ...back, ruleStates: [...back.ruleStates!, { id: "3.2", state: "agreed", detail: "" }] },
  );
  assert.deepEqual(joined.ruleStates, [
    { id: "3", state: "unasked", detail: "other wording once, agreed; seen again" },
  ]);
});

it("lets no stuck rule keep the others waiting for good", () => {
  const stuck = manyWishes(10, "building");
  const seen = new Set<string>();
  for (let second = 0; second < 8; second += 1) {
    const writtenAt = DateTime.add(stuck.writtenAt, { seconds: second });
    const prompt = freshPrompt({ ...stuck, writtenAt }, []);
    for (const [, id] of prompt.matchAll(/"wish (\d+)" building/g)) seen.add(id!);
  }
  assert.equal(seen.size, 10);
});

it("names what is wrong with the whole note before a long list of other problems", () => {
  const long = (length: number): StoredBrief => ({
    ...manyWishes(80),
    decisions: Array.from({ length: 80 }, (_, index) => ({
      id: String(index + 1),
      at: at(1),
      quote: "w".repeat(length),
      about: "",
    })),
  });
  const replaced = Array.from({ length: 12 }, (_, index) => ({
    ...replacedBy(String(index + 1), 6).replaced[0]!,
    oldWords: "something else",
  }));
  const refused = merge({ goal: " ", replaced }, long(430));
  const problem = "problem" in refused ? refused.problem : "";
  assert.match(
    problem,
    /^Decisions and passed-on wishes[^\n]*\nThe goal is empty\.\nDecision 1 says/,
  );
  assert.include(problem, "more)");
});

it("leaves a line for parts of a promise that found no room", () => {
  const part = (index: number) => `${index} ${"p".repeat(95)}`;
  const full: StoredBrief = {
    ...PREVIOUS,
    promises: [
      {
        ...PREVIOUS.promises[0]!,
        merged: Array.from({ length: 61 }, (_, index) => part(index + 100)),
      },
      { id: "promise-4", text: "Send the times" },
    ],
  };
  const brief = briefOf({ merged: [{ id: "promise-4", into: "promise-3" }] }, full);
  assert.equal(brief.promises[0]!.merged!.at(-1), "Send the times");
  const trace = brief.retired.at(-1)!;
  assert.match(trace, /^\d+ parts of promise-3 have no room any more: \["100 p/);
  assert.equal(Number(/^\d+/.exec(trace)![0]) + brief.promises[0]!.merged!.length, 62);
});

it("lets only a decision that stays take over another one", () => {
  const same = merge({ repeated: [{ id: "3.2", sameAs: "3" }] });
  assert.deepEqual("brief" in same ? same.brief.decisions.map(({ id }) => id) : null, ["3"]);
  for (const sameAs of ["the rule about words", "passed-2", "3.2"]) {
    assert.isTrue("problem" in merge({ repeated: [{ id: "3.2", sameAs }] }));
  }
  const each = [
    { id: "3", sameAs: "3.2" },
    { id: "3.2", sameAs: "3" },
  ];
  assert.isTrue("problem" in merge({ repeated: each }));
});

it("goes on from a brief and a note written before there were passed-on wishes and promises", () => {
  const before = { ...PREVIOUS, passedOn: [], promises: [] };
  const old = renderBrief(before).replace(/## Wishes of the user that[^]*(?=## Handover)/, "");
  assert.deepEqual(parseBrief(old), before);
  const {
    repeated: _,
    passedOn: __,
    promises: ___,
    corrected: ____,
    merged: _____,
    enforced: ______,
    ...value
  } = NOTE;
  const input = { value, noteRunId: "run:2", submittedAt: at(20), statements: [], previous: null };
  assert.isTrue("brief" in mergeNote(input));
});

it("fits into one message when every list is full", () => {
  const statements = Array.from({ length: 400 }, (_, index) => ({
    number: index + 1,
    at: at(1),
    text: `${index + 1} ${"wish ".repeat(100)}`,
  }));
  const previous: StoredBrief = {
    ...PREVIOUS,
    through: 300,
    unread: [],
    decisions: statements.slice(0, 300).map(({ number, at, text }) => ({
      id: String(number),
      at,
      quote: text.slice(0, 109),
      about: "",
    })),
    ruleStates: statements.slice(0, 300).map(({ number }) => ({
      id: String(number),
      state: "planned" as const,
      detail: number <= 40 ? "s".repeat(150) : `rule ${number}`,
    })),
    promises: Array.from({ length: 20 }, (_, index) => ({
      id: `promise-${index}`,
      text: "p".repeat(299),
      merged: ["m".repeat(100), "n".repeat(45)],
    })),
  };
  const wrong = mergeNote({
    value: {
      ...NOTE,
      replaced: Array.from({ length: 200 }, (_, index) => ({
        ...replacedBy(String(index + 1), 400, "wish").replaced[0]!,
        oldWords: "something else",
      })),
    },
    noteRunId: "run:2",
    submittedAt: at(20),
    statements: [...statements.slice(0, 399), { number: 400, at: at(9), text: "wish" }],
    previous: {
      ...previous,
      decisions: previous.decisions.map((decision) => ({ ...decision, about: "" })),
    },
  });
  assert.include("problem" in wrong ? wrong.problem : "", "more)");
  const prompt = notePrompt({
    previous,
    statements,
    problem: "problem" in wrong ? wrong.problem : null,
  });
  assert.isBelow(prompt.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  const merged = mergeNote({
    value: {
      ...NOTE,
      rules: Array.from({ length: 20 }, () => "r".repeat(300)),
      doneWhen: Array.from({ length: 20 }, () => "d".repeat(300)),
      openQuestions: Array.from({ length: 20 }, () => "q".repeat(300)),
      handover: "h".repeat(6_000),
      noDecision: statements.slice(337).map(({ number }) => number),
    },
    noteRunId: "run:2",
    submittedAt: at(20),
    statements,
    previous,
  });
  if (!("brief" in merged)) throw new Error(merged.problem);
  const fresh = freshPrompt(merged.brief, statements);
  assert.isBelow(fresh.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
});

it("says what became of a decision it drops", () => {
  const merged = merge({ ...replacedBy("3.2", 6), finished: [{ id: "3", why: "live" }] });
  assert.deepEqual("brief" in merged ? merged.brief.retired : null, [
    '[3.2] "yes" (replaced by message 6: "make it")',
    '[3] "say \\"free\\", not\\\\ \\"gratis\\"" (finished: live) about: "the wording"',
  ]);
});

it("reads a long history back over several notes and drops none of it silently", () => {
  // As the shop lead: 752 messages of 146 characters on average, and one huge paste.
  const start = DateTime.toEpochMillis(at(0));
  const statements = Array.from({ length: 752 }, (_, index) => ({
    number: index + 1,
    at: DateTime.toUtc(DateTime.makeUnsafe(start + index * 60_000)),
    text: `Message ${index + 1}. ${"words ".repeat(index === 700 ? 6_000 : 22)}`,
  }));
  const ignored = (number: number) => number % 25 === 0;
  const decided = (number: number) => number % 10 === 1;
  const listedIn = (prompt: string) =>
    [...prompt.matchAll(/^\[(\d+)\] \d{4}-/gm)].map(([, number]) => Number(number));

  let previous: StoredBrief | null = null;
  const seen = new Set<number>();
  let rounds = 0;
  do {
    rounds += 1;
    const prompt = notePrompt({ previous, statements, problem: null });
    assert.isBelow(prompt.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    const listed = listedIn(prompt);
    const known = new Set((previous?.decisions ?? []).map(({ id }) => id));
    for (const number of listed) seen.add(number);
    const merged = mergeNote({
      value: {
        ...NOTE,
        decisions: listed
          .filter((number) => decided(number) && !known.has(String(number)))
          .map((message) => ({ message, quote: `Message ${message}. words`, about: "" })),
        noDecision: listed.filter((number) => !decided(number) && !ignored(number)),
      },
      noteRunId: `run:${rounds}`,
      submittedAt: at(20),
      statements,
      previous,
    });
    if (!("brief" in merged)) throw new Error(merged.problem);
    const { brief }: { readonly brief: StoredBrief } = merged;
    const fresh = freshPrompt(brief, statements);
    assert.isBelow(fresh.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    assert.deepEqual(parseBrief(fresh), brief);
    // What no note covered yet is named, never just missing.
    assert.equal(brief.unread.length + seen.size, statements.length);
    for (const number of brief.unsorted) assert.include(fresh, statements[number - 1]!.text);
    previous = brief;
  } while (previous.unread.length > 0 && rounds < 5);

  assert.equal(rounds, 3);
  assert.deepEqual(
    previous.unsorted,
    statements.map(({ number }) => number).filter((number) => ignored(number) && !decided(number)),
  );
  assert.equal(
    previous.decisions.length,
    statements.filter(({ number }) => decided(number)).length,
  );
});

it.effect("reads a lead's messages without holding up the server's writes", () =>
  Effect.gen(function* () {
    const { queries, trace } = traceSqlRouting();
    const lead = ThreadId.make("lead");
    yield* trace(
      Effect.all([
        latestBrief(lead),
        contextIsStillEmpty(lead, "run"),
        userStatements(lead),
        saidToUser(lead, ["run"], 5),
        noticesSince(lead, at(1), "run"),
      ]),
    );
    assert.isAbove(queries.length, 5);
    assert.deepEqual([...new Set(queries.map(({ connection }) => connection))], ["reader"]);
  }).pipe(Effect.provide(layerReaderDatabase)),
);

it.effect("a snoozed question leaves no words of the user, but still reaches a fresh start", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lead = ThreadId.make("lead");
    const note = formatSnoozeTellMessage({ untilMs: DateTime.toEpochMillis(at(50)) });
    const add = (minute: number, id: string, text: string) =>
      sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${id}, ${lead}, 'user', 0, ${DateTime.formatIso(at(minute))},
          ${DateTime.formatIso(at(minute))},
          ${JSON.stringify({ createdBy: "user", text, attachments: [] })})`;
    yield* add(1, "message:1", "Ship it on Friday.");
    yield* add(2, snoozeTellMessageId("card"), note);
    yield* add(3, "message:2", "And keep the logo red.");

    // The notice keeps its number, or stored briefs would point at the wrong messages.
    assert.deepEqual(
      (yield* userStatements(lead)).map(({ number, text }) => [number, text]),
      [
        [1, "Ship it on Friday."],
        [3, "And keep the logo red."],
      ],
    );
    assert.deepEqual(
      (yield* noticesSince(lead, at(1), "run")).map(({ text }) => text),
      [note],
    );
  }).pipe(Effect.provide(layerReaderDatabase)),
);
