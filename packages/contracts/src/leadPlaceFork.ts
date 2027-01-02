/** Fork: where a thread was before the user put it under a lead, and what a lead hears of it. */
import * as Schema from "effect/Schema";

import { ASSISTANT_CITATION_MAX_ID_LENGTH } from "./assistantCitations.ts";
import { EnvironmentId, MessageId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

const LeadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type LeadRef = typeof LeadRef.Type;

/** Generic over the group, whose schema lives in the file that uses this one. */
export const leadPlaceOf = <Group extends Schema.Top>(group: Group) =>
  Schema.Struct({
    /** The thread this is about. Forks and subagents start with a copy, which means nothing. */
    of: ThreadId,
    /** The lead it is under now. One that is a lead itself has no other record of its machine. */
    lead: LeadRef,
    /** Since when, as an ISO string. What the user wrote before that is not for this lead. */
    since: Schema.optionalKey(Schema.String),
    /** The leads it was under before that one, the latest last. */
    leads: Schema.Array(LeadRef),
    /** How its own row was, if it had one of its own that was hidden. Times are ISO strings. */
    own: Schema.optionalKey(
      Schema.Struct({
        group: Schema.NullOr(group),
        pinnedAt: Schema.NullOr(Schema.String),
        pinOrderKey: Schema.NullOr(Schema.String),
        autoSettleDisabledAt: Schema.NullOr(Schema.String),
      }),
    ),
  });

/**
 * A lead the app sees right now, for a server that cannot ask the lead's machine. `was` has the
 * places it moved here from.
 */
export const LiveLead = Schema.Struct({
  ...LeadRef.fields,
  was: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
});
export type LiveLead = typeof LiveLead.Type;

export const MAX_SAID_TITLE = 300;
/** The id of a delegated thread holds its parent's: about 2,300 characters six levels down. */
const isIdLength = Schema.isMaxLength(ASSISTANT_CITATION_MAX_ID_LENGTH);

/**
 * What the user wrote to a thread under a lead, for that lead. It can come from another machine and
 * goes into a prompt, so nothing in it may be free text without a limit.
 */
export const SaidToThread = Schema.Struct({
  environmentId: EnvironmentId.check(isIdLength),
  threadId: ThreadId.check(isIdLength),
  title: Schema.String.check(Schema.isMaxLength(MAX_SAID_TITLE)),
  messageId: MessageId.check(isIdLength),
  at: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/)),
  text: Schema.String.check(Schema.isMaxLength(600)),
  /** `text` is only the start of it. */
  isShortened: Schema.Boolean,
  files: NonNegativeInt,
});
export type SaidToThread = typeof SaidToThread.Type;

/** The same in the lead's own history. `told`: the lead's agent has read it. */
export const LeadHeard = Schema.Struct({ ...SaidToThread.fields, told: Schema.Boolean });
export type LeadHeard = typeof LeadHeard.Type;
