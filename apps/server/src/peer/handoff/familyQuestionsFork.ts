import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";

/**
 * Fork: what tasks on other machines ask right now, as their followers here last heard. In memory
 * is enough, since a follower asks again when the server starts.
 */
const asked = new Map<string, ReadonlyArray<RuntimeRequestId>>();

export const noteTaskQuestions = (taskId: string, pending: ReadonlyArray<RuntimeRequestId>) => {
  if (pending.length === 0) asked.delete(taskId);
  else asked.set(taskId, pending);
};

export const questionsOfTask = (taskId: string): ReadonlyArray<RuntimeRequestId> =>
  asked.get(taskId) ?? [];
