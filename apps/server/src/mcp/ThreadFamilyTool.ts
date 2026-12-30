/** Fork: tells a machine that the parent or a child of a thread there has moved. */
import { ThreadFamilyInput, ThreadFamilyResult } from "@t3tools/contracts/familyLinksFork";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";

import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { FamilyLinks } from "../peer/handoff/FamilyLinksFork.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

/** Its own key, so that the sending half can name the tool without loading the receiving one. */
export class ThreadFamily extends Context.Service<
  ThreadFamily,
  Pick<FamilyLinks["Service"], "receive" | "isLeaving">
>()("t3/mcp/ThreadFamilyTool/ThreadFamily") {}

export const ThreadFamilyTool = Tool.make("t3_thread_family", {
  description:
    "Keeps parent and child threads linked after one of them moved to another T3 Code environment. Only a linked environment calls it, and only a move it can prove changes anything.",
  parameters: ThreadFamilyInput,
  success: ThreadFamilyResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, ThreadManagementService, ThreadFamily],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ThreadFamilyToolkit = Toolkit.make(ThreadFamilyTool);

export const layer = McpToolAccess.toLayer(ThreadFamilyToolkit, {
  t3_thread_family: McpToolAccess.startsThreads(
    () => ({}),
    (input) =>
      Effect.gen(function* () {
        const { client } = yield* McpInvocationContext.McpInvocationContext;
        if (client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment can say that a thread moved.",
          });
        return yield* (yield* ThreadFamily).receive(client.sessionId, input);
      }),
    "stamped",
  ),
});
