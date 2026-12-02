import { describe, expect, it } from "@effect/vitest";

import { carryTranslation, rekeyFork, translateLocale } from "./fork-i18n.ts";

describe("fork-i18n re-keying", () => {
  it("moves a translation to the new hash and converts it to GT v12's array form", () => {
    const previous = { old: "Started by {username}", gone: "Removed" };
    const next = { fresh: ["Started by ", ["username"]], kept: "Kept" };
    const { moves, ambiguous } = rekeyFork(previous, next);
    expect(Object.fromEntries(moves)).toEqual({ fresh: "old" });
    expect(ambiguous).toEqual([]);

    const de = { old: "Gestartet von {username}", gone: "Entfernt", kept: "Behalten" };
    expect(translateLocale(de, next, moves)).toEqual({
      catalog: { fresh: ["Gestartet von ", ["username"]], kept: "Behalten" },
      reset: [],
    });
  });

  it("leaves texts shared by several keys unpaired and reports them", () => {
    const { moves, ambiguous } = rekeyFork({ a: "Save", b: "Save" }, { c: "Save" });
    expect(moves.size).toBe(0);
    expect(ambiguous).toEqual(['a, b -> c "Save"']);
  });

  it("resets a translation that is not a simple {var} string", () => {
    const next = { fresh: ["Hi ", ["name"]] };
    const moves = new Map([["fresh", "old"]]);
    const de = { old: "{count, plural, one {x} other {y}}" };
    expect(translateLocale(de, next, moves)).toEqual({
      catalog: { fresh: ["Hi ", ["name"]] },
      reset: ['old -> fresh "{count, plural, one {x} other {y}}"'],
    });
  });

  it("keeps strings as strings when the new English is a string", () => {
    expect(carryTranslation("Hallo {name}", "Hello {name}")).toBe("Hallo {name}");
    expect(carryTranslation("{a}-{b}", [["a"], "-", ["b"]])).toEqual([["a"], "-", ["b"]]);
  });
});
