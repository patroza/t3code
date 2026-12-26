import { assert, it } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import * as DateTime from "effect/DateTime";

import {
  freshPrompt,
  type LeadNote,
  mergeNote,
  notePrompt,
  parseBrief,
  renderBrief,
  type StoredBrief,
} from "./LeadBriefFork.ts";

const at = (minute: number) =>
  DateTime.toUtc(DateTime.makeUnsafe(`2026-12-24T18:${String(minute).padStart(2, "0")}:00.000Z`));
const said = (number: number, text: string) => ({ number, at: at(number), text });

const NOTE: LeadNote = {
  goal: "Launch checkout.",
  decisions: [],
  replaced: [],
  finished: [],
  noDecision: [],
  rules: [],
  doneWhen: [],
  openQuestions: [],
  handover: "",
};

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
  ["a decision replaced by an older message", { replaced: [{ id: "3", by: 2 }] }],
  ["a decision it does not have", { finished: [{ id: "9", why: "done" }] }],
  ["a decision finished without a reason", { finished: [{ id: "3", why: " " }] }],
] satisfies ReadonlyArray<readonly [string, Partial<LeadNote>]>)("refuses %s", (_, note) => {
  assert.isTrue("problem" in merge(note));
});

it("says how much room is left for decisions before the note is written", () => {
  const long = (length: number): StoredBrief => ({
    ...PREVIOUS,
    decisions: [{ id: "3", at: at(3), quote: "x".repeat(length), about: "" }],
  });
  const prompt = notePrompt({
    previous: long(19_990),
    statements: [said(6, "Make it green")],
    problem: null,
  });
  assert.include(prompt, "10 are free");
  const note = { decisions: [{ message: 6, quote: "“green”", about: "the button" }] };
  assert.isTrue("brief" in merge(note, long(19_000)));
  const refused = merge(note, long(19_990));
  assert.include("problem" in refused ? refused.problem : "", "too many");
});

it("says what became of a decision it drops", () => {
  const merged = merge({ replaced: [{ id: "3.2", by: 6 }], finished: [{ id: "3", why: "live" }] });
  assert.deepEqual("brief" in merged ? merged.brief.retired : null, [
    '"yes" (replaced by message 6)',
    '"say \\"free\\", not\\\\ \\"gratis\\"" (finished: live)',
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
