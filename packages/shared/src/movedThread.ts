/** Fork: ids that change when a thread moves to another machine. */
import { isLedByTag, isWasLedByTag, PLACED_HERE_TAG } from "./leadThreads.ts";
import { isSnoozeTag, retagSnooze } from "./questionSnooze.ts";

/** FNV-1a with a seed. Only spreads ids of one thread apart; nothing relies on it as a secret. */
const hash32 = (text: string, seed: number): string => {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
  return ((hash ^ (hash >>> 13)) >>> 0).toString(16).padStart(8, "0");
};

/**
 * The id an open question gets in `newThreadId`. It is new, since the machine may still hold the
 * old one from an earlier move, and the same on both sides. The part before the UUID says who may
 * answer, so it stays.
 */
export const movedRequestId = (newThreadId: string, requestId: string): string => {
  const hex = [1, 2, 3, 4].map((seed) => hash32(`${newThreadId}\n${requestId}`, seed)).join("");
  const uuid = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20),
  ].join("-");
  return `${requestId.slice(0, -36)}${uuid}`;
};

/** The thread's tags at its new place. Its lead stays behind, so the tag that names it goes. */
export const movedTags = (
  newThreadId: string,
  tags: ReadonlyArray<string>,
  requestIds: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  tags.flatMap((tag) => {
    if (isLedByTag(tag) || isWasLedByTag(tag) || tag === PLACED_HERE_TAG) return [];
    if (!isSnoozeTag(tag)) return [tag];
    const id = requestIds.find((requestId) => tag.endsWith(`:${requestId.slice(-36)}`));
    return id === undefined ? [] : [retagSnooze(tag, movedRequestId(newThreadId, id))];
  });

/** How the id of a message begins that waited in the thread's queue. The run it had there follows. */
export const queuedPrefix = (newThreadId: string): string => `${newThreadId}:queued:`;

const MOVED_TASK = "node:moved-task:";

export const isMovedTaskId = (taskId: string): boolean => taskId.startsWith(MOVED_TASK);

/** The id a parent's record of a task gets in `newThreadId`, the same on both sides. */
export const movedTaskId = (newThreadId: string, taskId: string): string =>
  `${MOVED_TASK}${newThreadId}:${
    // One that moves again names its first id, or it would grow with each move.
    isMovedTaskId(taskId) ? taskId.replace(/^node:moved-task:thread:import:[^:]+:/, "") : taskId
  }`;
