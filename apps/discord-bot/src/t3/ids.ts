import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientSourceHint } from "@t3tools/contracts/identity";

function randomUuid(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const newCommandId = (): CommandId => CommandId.make(randomUuid());
export const newMessageId = (): MessageId => MessageId.make(randomUuid());
export const newProjectId = (): ProjectId => ProjectId.make(randomUuid());
export const newThreadId = (): ThreadId => ThreadId.make(randomUuid());

export function shortId(length = 8): string {
  return randomUuid().replaceAll("-", "").slice(0, length);
}

/** Name new chat worktrees for their source; legacy callers remain Discord by default. */
export function newChatWorktreeBranch(channel?: ClientSourceHint["channel"]): string {
  return `t3-${channel === "teams" ? "teams" : "discord"}/${shortId()}`;
}
