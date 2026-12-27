import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const story = Story.make({
  name: "idle-release",
  providers: {
    claude: {
      driver: "claudeAgent",
      idleTimeoutMs: 2 * 60_000,
      capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
    },
  },
  defaultModel: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-6" },
});

it.effect("a child's result wakes a parent whose idle process was closed meanwhile", () => {
  const parent = Thread.ref("released-parent");
  const child = Thread.ref("released-child");
  return story(
    Story.runningTurn(parent, "delegate a review"),
    Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
    Story.turnStarts(child, /review diff/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.advance("3 minutes"),
    Story.projection(parent, (p) => {
      assert.deepEqual(
        p.providerSessions.map((session) => session.status),
        ["stopped"],
      );
    }),
    Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
    Story.emit(Provider.turnCompleted(child)),
    Story.turnStarts(parent, /FOUND_BUG_42/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.runs(parent, ["completed", "completed"]),
    Story.projection(parent, (p) => {
      assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
    }),
  );
});
