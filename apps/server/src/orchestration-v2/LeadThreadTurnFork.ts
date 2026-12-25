import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  catchUpSinceOf,
  isLeadThread,
  LEAD_THREAD_INSTRUCTIONS,
  leadCatchUpInstructions,
} from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

type LeadTurn = Pick<ProviderAdapterTurnInput, "message" | "inlineContextLength"> & {
  readonly appThread: Pick<ProviderAdapterTurnInput["appThread"], "tags" | "lineage">;
};

/**
 * Puts the lead instructions in front of a lead's turn as inline context, the same way a context
 * handoff travels, so every provider gets them. A slash command must stay first in its prompt.
 */
export function withLeadInstructions<Input extends LeadTurn>(input: Input): Input {
  const userText = input.message.text.slice(input.inlineContextLength ?? 0);
  if (!isLeadThread(input.appThread) || userText.startsWith("/")) return input;
  const since = catchUpSinceOf(input.message.messageId);
  const rules =
    since === null
      ? LEAD_THREAD_INSTRUCTIONS
      : `${LEAD_THREAD_INSTRUCTIONS}\n\n${leadCatchUpInstructions(DateTime.formatIso(DateTime.makeUnsafe(since)))}`;
  const prefix = `${rules}\n\n`;
  return {
    ...input,
    message: { ...input.message, text: prefix + input.message.text },
    inlineContextLength: prefix.length + (input.inlineContextLength ?? 0),
  };
}

const isOn = (env: NodeJS.ProcessEnv): boolean =>
  !/(?:^|,)\s*lead_threads\s*=\s*(?:false|0|no|off)\s*(?:,|$)/i.test(
    env.T3CODE_FEATURE_FLAGS ?? "",
  );

/**
 * Read from T3CODE_FEATURE_FLAGS here, not in FeatureFlags.ts, whose upstream test pins every flag.
 * On unless the list says `lead_threads=false`.
 */
export const leadThreadsEnabled = Effect.map(HostProcess.Environment, isOn);

/** For code outside an Effect. Read on each call: the login shell's flags arrive after startup. */
export const leadThreadsOn = (): boolean => isOn(process.env);

/** Switched off, every lead is a normal thread again. */
export const makeLeadTurn = Effect.map(leadThreadsEnabled, (enabled) =>
  enabled ? withLeadInstructions : <Input extends LeadTurn>(input: Input): Input => input,
);
