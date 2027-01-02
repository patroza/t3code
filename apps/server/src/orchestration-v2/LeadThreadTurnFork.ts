import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type CatchUpPeriod,
  catchUpPeriod,
  freshStartAtOf,
  isCatchUpMessage,
  isLeadThread,
  LEAD_CHILD_INSTRUCTIONS,
  LEAD_THREAD_INSTRUCTIONS,
  leadCatchUpInstructions,
  mayStartFresh,
} from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import type * as EventSink from "./EventSink.ts";
import { type freshTurnContext, makeFreshTurnContext } from "./LeadFreshTurnFork.ts";
import { isLeadChild } from "./LeadFamilyFork.ts";
import { readHeard } from "./LeadHeardFork.ts";
import { joinedReports, reportsReceived, withJoinedReports } from "./LeadReportsFork.ts";

type LeadTurn = Pick<ProviderAdapterTurnInput, "message" | "inlineContextLength"> & {
  readonly appThread: Pick<ProviderAdapterTurnInput["appThread"], "tags" | "lineage">;
};

/**
 * Puts the lead instructions in front of a lead's turn as inline context, the same way a context
 * handoff travels, so every provider gets them. A slash command must stay first in its prompt.
 */
export function withLeadInstructions<Input extends LeadTurn>(
  input: Input,
  state: string | null = null,
  catchUp: CatchUpPeriod | null = null,
  heard: string | null = null,
): Input {
  const userText = input.message.text.slice(input.inlineContextLength ?? 0);
  if (!isLeadThread(input.appThread) || userText.startsWith("/")) return input;
  const rules = [
    LEAD_THREAD_INSTRUCTIONS,
    catchUp === null ? null : leadCatchUpInstructions(catchUp),
    state,
    heard,
  ];
  return withRules(input, rules.filter((part) => part !== null).join("\n\n"));
}

const catchUpOf = Effect.fnUntraced(function* ({ appThread, message }: ProviderAdapterTurnInput) {
  if (!isCatchUpMessage(message.messageId)) return null;
  return catchUpPeriod({
    thread: appThread,
    leadThreadId: appThread.id,
    messageId: message.messageId,
    ledSinceMs: DateTime.toEpochMillis(appThread.leadSince ?? appThread.createdAt),
    nowMs: DateTime.toEpochMillis(yield* DateTime.now),
    serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
});

/** The same for a thread under a lead. */
const withLeadChildInstructions = <Input extends LeadTurn>(input: Input): Input =>
  input.message.text.slice(input.inlineContextLength ?? 0).startsWith("/")
    ? input
    : withRules(input, LEAD_CHILD_INSTRUCTIONS);

function withRules<Input extends LeadTurn>(input: Input, rules: string): Input {
  const prefix = `${rules}\n\n`;
  return {
    ...input,
    message: { ...input.message, text: prefix + input.message.text },
    inlineContextLength: prefix.length + (input.inlineContextLength ?? 0),
  };
}

export const flagIs = (env: NodeJS.ProcessEnv, flag: string, values: string): boolean =>
  new RegExp(`(?:^|,)\\s*${flag}\\s*=\\s*(?:${values})\\s*(?:,|$)`, "i").test(
    env.T3CODE_FEATURE_FLAGS ?? "",
  );
const isOff = (env: NodeJS.ProcessEnv, flag: string) => flagIs(env, flag, "false|0|no|off");
const isOn = (env: NodeJS.ProcessEnv): boolean => !isOff(env, "lead_threads");

/**
 * Read from T3CODE_FEATURE_FLAGS here, not in FeatureFlags.ts, whose upstream test pins every flag.
 * On unless the list says `lead_threads=false`.
 */
export const leadThreadsEnabled = Effect.map(HostProcess.Environment, isOn);

/** For code outside an Effect. Read on each call: the login shell's flags arrive after startup. */
export const leadThreadsOn = (): boolean => isOn(process.env);

/** Whether reports to a lead are grouped. `lead_grouped_reports=false` brings T3 Code's own way back. */
export const leadReportsOn = (): boolean =>
  leadThreadsOn() && !isOff(process.env, "lead_grouped_reports");

const FRESH_START_TOKENS = 200_000;

/**
 * Which leads start fresh, and at what context size. Only those tagged for it, unless the server
 * says `lead_fresh_start=true` (every lead) or `=false` (none, whatever their tags say). The tag is
 * read each time, so switching one lead needs no restart. A lead can have a limit of its own.
 */
export const leadFreshStart = Effect.map(HostProcess.Environment, (env) => {
  const never = !isOn(env) || isOff(env, "lead_fresh_start");
  const always = flagIs(env, "lead_fresh_start", "true|1|yes|on");
  // For trying it out without filling a real context.
  const custom = Number(env.T3CODE_LEAD_FRESH_START_TOKENS);
  const limit = Number.isSafeInteger(custom) && custom > 0 ? custom : FRESH_START_TOKENS;
  return {
    never,
    limitOf: (thread: Parameters<typeof freshStartAtOf>[0]): number =>
      freshStartAtOf(thread) ?? limit,
    allows: (thread: Parameters<typeof isLeadThread>[0]): boolean =>
      !never && (always ? isLeadThread(thread) : mayStartFresh(thread)),
  };
});

/**
 * ProviderSessionManager's hook: a lead's prompt, and what to record once the provider has it.
 * Switched off, every lead is a normal thread again.
 */
export const makeLeadTurn = Effect.fn("LeadThreadTurn.make")(function* (
  store: Parameters<typeof freshTurnContext>[0] & Parameters<typeof isLeadChild>[0],
  eventSink: Pick<EventSink.EventSinkV2["Service"], "write">,
  idAllocator: Pick<IdAllocator.IdAllocatorV2["Service"], "allocate">,
) {
  const enabled = yield* leadThreadsEnabled;
  const { allows } = yield* leadFreshStart;
  const freshContext = yield* makeFreshTurnContext;

  const withReports = Effect.fn("LeadThreadTurn.withReports")(function* (
    input: ProviderAdapterTurnInput,
  ) {
    const { threadId, runId } = input;
    const reports = yield* joinedReports(store, threadId, runId);
    if (reports.length === 0) return { turn: input, received: Effect.void };
    const { messageId } = input.message;
    const own = (yield* store.getMessagesById(threadId, [messageId])).get(messageId);
    const received = Effect.gen(function* () {
      const events = reportsReceived(reports, input.providerThread, yield* DateTime.now);
      yield* eventSink.write({
        events: yield* Effect.forEach(events, (event) =>
          Effect.map(
            idAllocator.allocate.event({ threadId }),
            (id) => ({ ...event, id }) as OrchestrationV2DomainEvent,
          ),
        ),
      });
    }).pipe(
      // Unrecorded, the reports are queued again when the turn ends: twice is better than never.
      Effect.catchCause((cause) =>
        Effect.logWarning("recording that a lead got its reports failed", { threadId, cause }),
      ),
    );
    return { turn: withJoinedReports(input, own, reports), received };
  });

  return (input: ProviderAdapterTurnInput) =>
    !enabled
      ? Effect.succeed({ turn: input, received: Effect.void })
      : !isLeadThread(input.appThread)
        ? Effect.map(isLeadChild(store, input.appThread), (child) => ({
            turn: child ? withLeadChildInstructions(input) : input,
            received: Effect.void,
          }))
        : Effect.all([
            withReports(input).pipe(
              // They stay unread and come back after this turn.
              Effect.catchCause((cause) =>
                Effect.logWarning("adding a lead's waiting reports failed", { cause }).pipe(
                  Effect.as({ turn: input, received: Effect.void }),
                ),
              ),
            ),
            freshContext(store, input, allows(input.appThread)),
            catchUpOf(input),
            readHeard(store, eventSink, input),
          ]).pipe(
            Effect.map(([{ turn, received }, state, catchUp, heard]) => ({
              turn: withLeadInstructions(turn, state, catchUp, heard.note),
              received: Effect.andThen(received, heard.received),
            })),
          );
});
