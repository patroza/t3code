import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { ServerConfig } from "../config.ts";

/** Retain webhook debug rows for at most one day. */
const WEBHOOK_DEBUG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Safety cap so a flood cannot grow a source file without bound. */
const WEBHOOK_DEBUG_MAX_RECORDS = 5_000;
/** Compact once the append-only log reaches this multiple of maxRecords. */
const WEBHOOK_DEBUG_COMPACT_MULTIPLIER = 2;
/** Cap stored request body previews (invalid/ignored diagnosis). */
const WEBHOOK_DEBUG_BODY_PREVIEW_CHARS = 4_000;

export interface WebhookDebugLogOptions {
  readonly maxAgeMs?: number;
  readonly maxRecords?: number;
  readonly compactAtRecords?: number;
}

/** Inbound integration webhook sources; each writes its own `<source>-webhook-debug.ndjson`. */
export type WebhookSource = "github" | "jira";

export type WebhookDebugOutcome =
  | "disabled_404"
  | "too_large_413"
  | "unauthorized_401"
  | "invalid_400"
  | "missing_delivery_id_400"
  | "ignored_202"
  | "repo_denied_202"
  | "project_denied_202"
  | "accepted_202";

export interface WebhookDebugRecord {
  readonly ts: string;
  readonly source: WebhookSource;
  readonly outcome: WebhookDebugOutcome;
  readonly status: number;
  readonly reason?: string;
  readonly bodyBytes: number;
  readonly bodyPreview?: string;
  readonly deliveryId?: string;
  readonly webhookEvent?: string;
  readonly mention?: string;
  readonly repository?: string;
  readonly pullRequestNumber?: number;
  readonly commentSurface?: string;
  readonly issueKey?: string;
  readonly projectKey?: string;
  readonly commentId?: string;
  readonly prompt?: string;
  readonly commentText?: string;
  readonly actorDisplayName?: string | null;
  readonly actorAccountId?: string | null;
}

export type WebhookDebugAppendInput = Omit<WebhookDebugRecord, "ts" | "source"> & {
  readonly ts?: string;
};

export function previewWebhookBody(
  body: string,
  maxChars: number = WEBHOOK_DEBUG_BODY_PREVIEW_CHARS,
): { readonly bodyBytes: number; readonly bodyPreview: string } {
  const bodyBytes = new TextEncoder().encode(body).byteLength;
  if (body.length <= maxChars) {
    return { bodyBytes, bodyPreview: body };
  }
  return {
    bodyBytes,
    bodyPreview: `${body.slice(0, maxChars)}…`,
  };
}

/**
 * Classify why a raw webhook body failed decode.
 * Distinguishes broken JSON (common for Automation custom data with raw newlines)
 * from schema mismatches on otherwise valid JSON.
 */
export function classifyWebhookBodyFailure(body: string): {
  readonly reason: "json_parse_failed" | "schema_decode_failed" | "empty_body";
  readonly detail?: string;
} {
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return { reason: "empty_body" };
  }
  try {
    JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { reason: "json_parse_failed", detail: detail.slice(0, 300) };
  }
  return { reason: "schema_decode_failed" };
}

export function pruneWebhookDebugRecords(
  records: ReadonlyArray<WebhookDebugRecord>,
  nowMs: number,
  maxAgeMs: number = WEBHOOK_DEBUG_MAX_AGE_MS,
  maxRecords: number = WEBHOOK_DEBUG_MAX_RECORDS,
): WebhookDebugRecord[] {
  const cutoff = nowMs - maxAgeMs;
  const kept = records.filter((record) => {
    const ms = Date.parse(record.ts);
    if (Number.isNaN(ms)) return false;
    return ms >= cutoff;
  });
  if (kept.length <= maxRecords) return kept;
  // Keep the newest N when over the hard cap.
  return kept.slice(kept.length - maxRecords);
}

function parseDebugNdjson(raw: string): WebhookDebugRecord[] {
  const records: WebhookDebugRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "ts" in parsed &&
        typeof (parsed as { ts: unknown }).ts === "string" &&
        "outcome" in parsed &&
        typeof (parsed as { outcome: unknown }).outcome === "string" &&
        "status" in parsed &&
        typeof (parsed as { status: unknown }).status === "number"
      ) {
        records.push(parsed as WebhookDebugRecord);
      }
    } catch {
      // Drop corrupt lines; file is best-effort diagnostics only.
    }
  }
  return records;
}

function encodeDebugRecord(record: WebhookDebugRecord): string {
  return `${JSON.stringify(record)}\n`;
}

function encodeDebugNdjson(records: ReadonlyArray<WebhookDebugRecord>): string {
  if (records.length === 0) return "";
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function oldestTimestampMs(records: ReadonlyArray<WebhookDebugRecord>): number | null {
  let oldest: number | null = null;
  for (const record of records) {
    const ms = Date.parse(record.ts);
    if (!Number.isNaN(ms) && (oldest === null || ms < oldest)) {
      oldest = ms;
    }
  }
  return oldest;
}

function countNonEmptyLines(raw: string): number {
  let count = 0;
  for (const line of raw.split("\n")) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

interface LogState {
  readonly lineCount: number;
  readonly oldestTsMs: number | null;
  readonly lastCompactedAtMs: number;
  readonly dirEnsured: boolean;
}

export class WebhookDebugLog extends Context.Service<
  WebhookDebugLog,
  {
    readonly append: (input: WebhookDebugAppendInput) => Effect.Effect<void>;
  }
>()("t3/webhooks/WebhookDebugLog") {}

// One instance per source: each webhook route provides its own, and only that source's file is touched.
const make = Effect.fn("WebhookDebugLog.make")(function* (
  source: WebhookSource,
  options?: WebhookDebugLogOptions,
) {
  const config = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const maxAgeMs = options?.maxAgeMs ?? WEBHOOK_DEBUG_MAX_AGE_MS;
  const maxRecords = options?.maxRecords ?? WEBHOOK_DEBUG_MAX_RECORDS;
  const compactAtRecords = Math.max(
    maxRecords + 1,
    options?.compactAtRecords ?? maxRecords * WEBHOOK_DEBUG_COMPACT_MULTIPLIER,
  );
  const bootNowMs = yield* Clock.currentTimeMillis;
  const filePath = path.join(config.stateDir, `${source}-webhook-debug.ndjson`);
  const lock = yield* Semaphore.make(1);

  const persistAtomically = (next: ReadonlyArray<WebhookDebugRecord>) =>
    writeFileStringAtomically({
      filePath,
      contents: encodeDebugNdjson(next),
    }).pipe(
      Effect.as(true),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to persist webhook debug log", {
          filePath,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

  const initialRaw = yield* fileSystem.readFileString(filePath).pipe(
    Effect.map((raw): string | null => raw),
    Effect.orElseSucceed((): string | null => null),
  );

  let initialState: LogState;
  if (initialRaw === null) {
    initialState = {
      lineCount: 0,
      oldestTsMs: null,
      lastCompactedAtMs: bootNowMs,
      dirEnsured: false,
    };
  } else {
    const rawLineCount = countNonEmptyLines(initialRaw);
    const parsed = parseDebugNdjson(initialRaw);
    const pruned = pruneWebhookDebugRecords(parsed, bootNowMs, maxAgeMs, maxRecords);
    const missingTrailingNewline = initialRaw.length > 0 && !initialRaw.endsWith("\n");
    // Only rewrite on boot when retention, corrupt lines, or a missing trailing newline require it.
    let finalCount = rawLineCount;
    let finalOldest = oldestTimestampMs(parsed);
    if (pruned.length !== rawLineCount || missingTrailingNewline) {
      const persisted = yield* persistAtomically(pruned);
      if (persisted) {
        finalCount = pruned.length;
        finalOldest = oldestTimestampMs(pruned);
      }
    }
    initialState = {
      lineCount: finalCount,
      oldestTsMs: finalOldest,
      lastCompactedAtMs: bootNowMs,
      dirEnsured: true,
    };
  }

  const state = yield* Ref.make(initialState);

  const compact = Effect.fn("WebhookDebugLog.compact")(function* (
    nowMs: number,
    fallbackLineCount: number,
    fallbackOldestTsMs: number | null,
  ) {
    const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const pruned = pruneWebhookDebugRecords(parseDebugNdjson(raw), nowMs, maxAgeMs, maxRecords);
    const persisted = yield* persistAtomically(pruned);
    yield* Ref.set(state, {
      lineCount: persisted ? pruned.length : fallbackLineCount,
      oldestTsMs: persisted ? oldestTimestampMs(pruned) : fallbackOldestTsMs,
      lastCompactedAtMs: nowMs,
      dirEnsured: true,
    });
  });

  return WebhookDebugLog.of({
    append: Effect.fn("WebhookDebugLog.append")((input) =>
      lock
        .withPermit(
          Effect.gen(function* () {
            const ts = input.ts ?? DateTime.formatIso(yield* DateTime.now);
            const record: WebhookDebugRecord = { ...input, source, ts };
            const parsedTs = Date.parse(ts);
            const nowMs = Number.isNaN(parsedTs) ? yield* Clock.currentTimeMillis : parsedTs;
            const current = yield* Ref.get(state);
            if (!current.dirEnsured) {
              yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
            }
            yield* fileSystem.writeFileString(filePath, encodeDebugRecord(record), {
              flag: "a",
              mode: 0o600,
            });
            const nextLineCount = current.lineCount + 1;
            const nextOldestTsMs =
              current.oldestTsMs === null ? nowMs : Math.min(current.oldestTsMs, nowMs);
            const overCount = nextLineCount >= compactAtRecords;
            const overAge =
              nextOldestTsMs !== null &&
              nowMs - nextOldestTsMs > maxAgeMs &&
              nowMs - current.lastCompactedAtMs >= maxAgeMs;
            if (overCount || overAge) {
              yield* compact(nowMs, nextLineCount, nextOldestTsMs);
            } else {
              yield* Ref.set(state, {
                lineCount: nextLineCount,
                oldestTsMs: nextOldestTsMs,
                lastCompactedAtMs: current.lastCompactedAtMs,
                dirEnsured: true,
              });
            }
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Webhook debug append failed", {
              source,
              cause,
            }),
          ),
        ),
    ),
  });
});

export const layer = (source: WebhookSource, options?: WebhookDebugLogOptions) =>
  Layer.effect(WebhookDebugLog, make(source, options));
