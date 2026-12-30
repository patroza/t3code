/** Fork: keeps a parent away from a thread that its child is only said to have become. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { isUnconfirmed } from "../../orchestration-v2/FamilyUpdateFork.ts";
import type { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import type { PeerLinks } from "../PeerLinks.ts";

/** Without a link the call fails anyway, and says so. With one, FamilyLinksFork.ts asks soon. */
export const refuseUnconfirmed = Effect.fn("FamilyLinks.refuseUnconfirmed")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  links: Pick<PeerLinks["Service"], "get">,
  scope: Pick<McpInvocationScope, "thread">,
  environmentId: EnvironmentId,
  threadId: unknown,
) {
  if (scope.thread === undefined || typeof threadId !== "string") return;
  const failure = new OrchestratorMcpFailure({
    // Not final, so what follows the task tries again.
    code: "orchestration_error",
    message:
      "It is not confirmed yet that this thread moved to that environment. Try again in a few minutes.",
  });
  const { subagents } = yield* threads
    .getThreadRecords(scope.thread.threadId, ["subagents"])
    .pipe(Effect.mapError(() => failure));
  if (!isUnconfirmed(subagents, { environmentId, threadId: threadId as ThreadId })) return;
  const link = yield* links.get(environmentId).pipe(Effect.mapError(() => failure));
  if (Option.isSome(link)) return yield* failure;
});
