/** Fork: a lead's brief as every client shows it, folded away above the lead's threads. */
import type { LeadBrief } from "@t3tools/contracts/leadThreadRpc";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";

import { type Msg, msg } from "gt-i18n";

export interface LeadBriefItem {
  readonly key: string;
  readonly text: string;
  /** What a quote of the user is about, and who passed it on. */
  readonly about: string | null;
}

export interface LeadBriefSection {
  readonly label: string | Msg;
  readonly items: ReadonlyArray<LeadBriefItem>;
}

export interface LeadBriefView {
  readonly sections: ReadonlyArray<LeadBriefSection>;
  readonly footer: ReadonlyArray<string | Msg>;
}

const lines = (values: ReadonlyArray<string>): ReadonlyArray<LeadBriefItem> =>
  values.map((text, index) => ({ key: `${index}:${text}`, text, about: null }));
const quotes = (values: LeadBrief["decisions"]): ReadonlyArray<LeadBriefItem> =>
  values.map(({ id, quote, about }) => ({ key: id, text: `“${quote}”`, about }));

const checks = (values: LeadBrief["checks"] = []): ReadonlyArray<LeadBriefItem> =>
  values.map(({ check, wishes, yesPassedOnBy }, index) => ({
    key: `${index}:${check}`,
    text: `${check} (${wishes})`,
    about: yesPassedOnBy,
  }));

const rules = (values: LeadBrief["ruleStates"] = []): ReadonlyArray<LeadBriefItem> =>
  values.map(({ id, quote, detail }) => ({
    key: id,
    text: `“${quote}”`,
    about: detail === "" ? null : detail,
  }));

const writtenAgo = (writtenMs: number, nowMs: number): string | Msg => {
  const minutes = Math.max(0, Math.floor((nowMs - writtenMs) / 60_000));
  if (minutes < 60) return msg`Written ${{ count: minutes }}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? msg`Written ${{ count: hours }}h ago`
    : msg`Written ${{ count: Math.floor(hours / 24) }}d ago`;
};

/** Null while there is no brief to show. */
export function leadBriefView(
  result: AsyncResult.AsyncResult<{ readonly brief: LeadBrief | null }, unknown>,
  // oxlint-disable-next-line effecttsgo/global-date -- a label for the viewer's own clock, outside an Effect
  nowMs: number = Date.now(),
): LeadBriefView | null {
  const brief = Option.getOrUndefined(AsyncResult.value(result))?.brief ?? null;
  if (brief === null) return null;
  const sections: ReadonlyArray<LeadBriefSection> = [
    { label: msg("Goal"), items: lines([brief.goal]) },
    { label: msg("Your decisions"), items: quotes(brief.decisions) },
    {
      label: msg("Passed on by others, not said here"),
      items: (brief.passedOn ?? []).map(({ id, quote, by, about }) => ({
        key: id,
        text: `“${quote}”`,
        about: about === null ? by : `${by} · ${about}`,
      })),
    },
    {
      label: msg("Becoming a lint rule or test"),
      items: rules(
        brief.ruleStates?.filter(
          ({ state }) => state === "agreed" || state === "planned" || state === "building",
        ),
      ),
    },
    {
      label: msg("Your wishes that a check enforces"),
      items: [
        ...checks(brief.checks?.filter(({ yesPassedOnBy }) => yesPassedOnBy === null)),
        ...rules(brief.ruleStates?.filter(({ state }) => state === "working")),
      ],
    },
    {
      label: msg("Enforced by a check, with your yes passed on by others"),
      items: checks(brief.checks?.filter(({ yesPassedOnBy }) => yesPassedOnBy !== null)),
    },
    { label: msg("Promised to you"), items: lines(brief.promises ?? []) },
    { label: msg("Rules and limits"), items: lines(brief.rules) },
    { label: msg("Done when"), items: lines(brief.doneWhen) },
    { label: msg("Open questions"), items: lines(brief.openQuestions) },
    { label: msg("Your other messages"), items: quotes(brief.unsorted) },
  ];
  return {
    sections: sections.filter(({ items }) => items.length > 0),
    footer: [
      ...(brief.unreadCount === 0
        ? []
        : [msg`Your older messages not in it yet: ${{ count: brief.unreadCount }}`]),
      writtenAgo(DateTime.toEpochMillis(brief.writtenAt), nowMs),
      msg("To correct it, tell the lead."),
    ],
  };
}
