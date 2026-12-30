/** Fork: takes the parts of a moving thread that come ahead of `t3_thread_import`. */
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadImportPartInput, ThreadImportPartResult } from "@t3tools/contracts/threadMoveFork";
import * as Context from "effect/Context";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";

import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ThreadArrival } from "../peer/handoff/ThreadArrivalFork.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

/** Its own key, so that the sending half can name the tool without loading the receiving one. */
export class ThreadArrivalParts extends Context.Service<
  ThreadArrivalParts,
  Pick<ThreadArrival["Service"], "part">
>()("t3/mcp/ThreadImportPartTool/ThreadArrivalParts") {}

export const ThreadImportPartTool = Tool.make("t3_thread_import_part", {
  description:
    "Takes one part of a thread that another T3 Code environment is moving here, before `t3_thread_import` creates it. Repeating a part changes nothing.",
  parameters: ThreadImportPartInput,
  success: ThreadImportPartResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService,
    ThreadArrivalParts,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ThreadImportPartToolkit = Toolkit.make(ThreadImportPartTool);

export const layer = McpToolAccess.toLayer(ThreadImportPartToolkit, {
  t3_thread_import_part: McpToolAccess.startsThreads(
    () => ({}),
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment moving a thread here can send its parts.",
          });
        return yield* (yield* ThreadArrivalParts).part(input);
      }),
    "stamped",
  ),
});
