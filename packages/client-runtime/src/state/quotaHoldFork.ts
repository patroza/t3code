import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { markedTextEnglish } from "../errors/translatable.ts";
import type { ThreadRunSummary } from "./models.ts";
import type { ProviderDrivers } from "./threadExecution.ts";

const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000;

/** Formats a quota reset ISO timestamp in the viewer's local time. */
export function formatQuotaHoldTime(
  resetAt: string,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  locale?: string,
  timeZone?: string,
): string {
  const parsed = DateTime.make(resetAt);
  if (Option.isNone(parsed)) return resetAt;
  const resetMs = DateTime.toEpochMillis(parsed.value);
  const zoneOption = timeZone === undefined ? {} : { timeZone };
  const dayKey = (epochMs: number) =>
    new Intl.DateTimeFormat("en-CA", {
      ...zoneOption,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(epochMs);
  if (dayKey(resetMs) === dayKey(now)) {
    return new Intl.DateTimeFormat(locale, {
      ...zoneOption,
      hour: "2-digit",
      minute: "2-digit",
    }).format(resetMs);
  }
  const delta = resetMs - now;
  if (delta > 0 && delta < SIX_DAYS_MS) {
    return new Intl.DateTimeFormat(locale, {
      ...zoneOption,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(resetMs);
  }
  return new Intl.DateTimeFormat(locale, {
    ...zoneOption,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(resetMs);
}

/** Starting-row presentation when a delegated run is parked on an exhausted account quota. */
export function quotaHoldStarting(
  run: OrchestrationV2ThreadProjection["runs"][number],
  session: OrchestrationV2ProviderSession | undefined,
  providers: ProviderDrivers | undefined,
  now?: number,
):
  | Pick<
      ThreadRunSummary,
      "providerStartingLabel" | "providerStartingLabelMsg" | "providerStarting"
    >
  | undefined {
  if (run.status !== "starting" || run.quotaHold === undefined) return undefined;
  const { account, resetAt } = run.quotaHold;
  const label =
    resetAt === null
      ? msg`Waiting for ${{ account }} (reset time unknown)`
      : msg`Waiting for ${{ account }}, free again at ${{ time: formatQuotaHoldTime(resetAt, now) }}`;
  const provider = providers?.find((candidate) => candidate.instanceId === run.providerInstanceId);
  const driver = session?.driver ?? provider?.driver;
  return {
    providerStartingLabel: markedTextEnglish([label]),
    providerStartingLabelMsg: label,
    ...(driver === undefined
      ? {}
      : { providerStarting: { instanceId: run.providerInstanceId, driver } }),
  };
}
