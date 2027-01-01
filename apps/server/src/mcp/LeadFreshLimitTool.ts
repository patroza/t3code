/** Fork: reads and sets the context size at which one lead starts fresh. The apps have no control for it. */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { freshStartAtTag, isFreshStartAtTag, isLeadThread } from "@t3tools/shared/leadThreads";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { leadFreshStart } from "../orchestration-v2/LeadThreadTurnFork.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { getThreadWithoutLinks } from "../orchestration-v2/ThreadWithoutLinksFork.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "./threadAccess.ts";

export const LEAD_FRESH_LIMIT = "lead_fresh_limit";

/** A fresh start costs two turns, so below this a lead would do little else. */
const MIN_TOKENS = 100_000;

const LeadFreshLimitTool = Tool.make(LEAD_FRESH_LIMIT, {
  description:
    "Read the context size in tokens at which a lead thread starts fresh, or set one for that lead alone. Without `tokens` and `reset` it only reads. Set or reset it only when the user asked for that.",
  parameters: Schema.Struct({
    threadId: Schema.optional(
      Schema.String.annotate({ description: "A lead on this machine. Default: this thread." }),
    ),
    tokens: Schema.optional(
      Schema.Int.annotate({
        description: `At least ${MIN_TOKENS}. A lead never goes above 60% of its model's context.`,
      }),
    ),
    reset: Schema.optional(
      Schema.Boolean.annotate({ description: "Go back to the limit all leads have." }),
    ),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    tokens: Schema.Int,
    own: Schema.Boolean.annotate({ description: "Whether this lead has a limit of its own." }),
    startsFresh: Schema.Boolean.annotate({ description: "Whether it starts fresh at all." }),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService,
    ProjectionStore.ProjectionStoreV2,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Limit for a lead's fresh start")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LeadFreshLimitToolkit = Toolkit.make(LeadFreshLimitTool);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const leadOf = Effect.fn("LeadFreshLimitTool.leadOf")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = yield* getThreadWithoutLinks(projections, threadId).pipe(
    Effect.mapError(() => invalid(`There is no thread ${threadId} on this machine.`)),
  );
  return isLeadThread(thread) ? thread : yield* invalid(`Thread ${threadId} is not a lead.`);
});

const leadFreshLimit = Effect.fn("LeadFreshLimitTool.run")(function* (
  input: Tool.Parameters<typeof LeadFreshLimitTool>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = (yield* McpInvocationContext.requireThreadScope(scope, "Reading this limit"))
    .thread.threadId;
  yield* leadOf(caller);
  const { limitOf, allows } = yield* leadFreshStart;
  const threadId = input.threadId === undefined ? caller : ThreadId.make(input.threadId);
  const before = yield* leadOf(threadId);
  const { tokens, reset = false } = input;
  if (tokens !== undefined && reset) return yield* invalid("Give `tokens` or `reset`, not both.");
  if (tokens !== undefined && tokens < MIN_TOKENS) {
    return yield* invalid(`\`tokens\` must be at least ${MIN_TOKENS}.`);
  }
  if (tokens !== undefined || reset) {
    const threads = yield* ThreadManagementService;
    const wanted = tokens === undefined ? null : freshStartAtTag(tokens);
    const old = (before.tags ?? []).filter((tag) => isFreshStartAtTag(tag) && tag !== wanted);
    // The new one first: a lead is never without the limit it had or gets.
    for (const tag of wanted === null ? old : [wanted, ...old]) {
      yield* threads
        .dispatch({
          type: "thread.tag.set",
          commandId: yield* newCommandId(),
          threadId,
          tag,
          tagged: tag === wanted,
        })
        .pipe(Effect.mapError(dispatchFailure));
    }
  }
  const lead = yield* leadOf(threadId);
  return {
    threadId,
    tokens: limitOf(lead),
    own: (lead.tags ?? []).some(isFreshStartAtTag),
    startsFresh: allows(lead),
  };
});

export const layer = McpToolAccess.toLayer(LeadFreshLimitToolkit, {
  lead_fresh_limit: McpToolAccess.actsAsCaller(leadFreshLimit),
});
