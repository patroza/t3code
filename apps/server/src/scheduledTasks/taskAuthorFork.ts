/**
 * Fork: whose words a scheduled task speaks. Its runs go out under `createdBy`, so a task the user
 * made stops being theirs once an agent decides what it says. That holds for good: a later save by
 * the user can carry the agent's words along unseen.
 */
import type { OrchestrationV2Actor } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";

type Author = Pick<ScheduledTask, "createdBy" | "creationSource">;

/** The author after an agent's edit. A webhook's request fills in the words, and an agent can send one. */
export const authorAfterAgentEdit = (
  existing: Author & Pick<ScheduledTask, "prompt" | "schedule">,
  edit: {
    readonly prompt?: string | undefined;
    readonly schedule?: { readonly type: string } | undefined;
  },
): Author =>
  (edit.prompt !== undefined && edit.prompt !== existing.prompt) ||
  (edit.schedule?.type === "webhook" && existing.schedule.type !== "webhook")
    ? { createdBy: "agent", creationSource: "mcp" }
    : { createdBy: existing.createdBy, creationSource: existing.creationSource };

/** What a save stores: the first author, unless this save hands the task to an agent. */
export const storedAuthor = (
  existing: OrchestrationV2Actor | undefined,
  saved: OrchestrationV2Actor | undefined,
): OrchestrationV2Actor | undefined => (saved === "agent" ? "agent" : existing);
