import { assert, it } from "@effect/vitest";

import { isUsersOwnWords } from "./LeadHeardFork.ts";

type Args = Parameters<typeof isUsersOwnWords>;
const counts = (item: object, run: object | null = {}, channel?: string) =>
  isUsersOwnWords(
    {
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: "message",
      text: "Use the blue button",
      attachments: [],
      ...item,
    } as unknown as Args[0],
    (run === null ? undefined : { userMessageId: "message", ...run }) as Args[1],
    (channel === undefined ? undefined : { channel }) as Args[2],
  );

it("counts only what the user typed to the thread's agent", () => {
  assert.isTrue(counts({}));
  assert.isTrue(counts({ creationSource: "mobile" }, {}, "mobile"));
  // One that joined a turn T3 Code continued is still the user's.
  assert.isTrue(counts({}, { userMessageId: "other", manualContinuationOfRunId: "run" }));

  const others: ReadonlyArray<Parameters<typeof counts>> = [
    [{ createdBy: "agent" }],
    [{ creationSource: "mcp" }],
    [{ scheduledTaskId: "task" }],
    [{ senderThreadId: "thread" }],
    [{ linkedSender: {} }],
    [{ context: { guest: {} } }],
    [{ text: "/compact" }],
    [{ text: "/clear" }],
    // An answer to a card, which has its own way to the lead.
    [{ messageId: "async-answer:request" }],
    // A history that was brought here.
    [{}, null],
    [{}, { manualContinuationOfRunId: "run" }],
    [{}, { restartContinuationOfRunId: "run" }],
    [{}, { usageLimitContinuationOfRunId: "run" }],
    [{}, {}, "bot"],
    [{}, {}, "github"],
  ];
  for (const other of others) assert.isFalse(counts(...other), JSON.stringify(other));
});
