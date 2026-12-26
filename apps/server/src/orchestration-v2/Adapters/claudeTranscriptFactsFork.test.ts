import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readClaudeTranscriptText } from "./claudePreparedCompaction.ts";
import { transcriptFacts } from "./claudeTranscriptFactsFork.ts";

it.effect("keeps only the facts of a transcript, and reads one at a time", () =>
  Effect.gen(function* () {
    let reading = 0;
    let most = 0;
    const read = Effect.gen(function* () {
      most = Math.max(most, ++reading);
      yield* Effect.yieldNow;
      reading--;
      return { path: "/session.jsonl", ...readClaudeTranscriptText('{"type":"user"}\n{}\n') };
    });
    const facts = transcriptFacts(read, (entries) => ({ count: entries?.length }));
    const found = yield* Effect.all([facts, facts, facts], { concurrency: "unbounded" });
    assert.deepEqual(found[2], { path: "/session.jsonl", backgroundTasks: false, count: 2 });
    assert.equal(most, 1);
    assert.isUndefined(yield* transcriptFacts(Effect.undefined, () => ({})));
  }),
);
