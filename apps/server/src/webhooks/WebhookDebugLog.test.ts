import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import {
  WebhookDebugLog,
  layer as webhookDebugLogLayer,
  type WebhookDebugLogOptions,
  type WebhookDebugRecord,
} from "./WebhookDebugLog.ts";

const FIXED_EPOCH_MS = 1_766_800_000_000;
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const makeTestLayer = (
  baseDir: string,
  options?: WebhookDebugLogOptions,
  source: "github" | "jira" = "github",
) => {
  const configLayer = ServerConfig.layerTest(process.cwd(), baseDir);
  return webhookDebugLogLayer(source, options).pipe(
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeServices.layer),
  );
};

const readRecords = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(filePath);
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as WebhookDebugRecord);
  });

describe("WebhookDebugLog", () => {
  it.effect("appends one line per message and compacts only once the threshold is reached", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_EPOCH_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-webhook-debug-" });
        const stateDir = path.join(dir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const filePath = path.join(stateDir, "github-webhook-debug.ndjson");
        const baseMs = FIXED_EPOCH_MS - 60_000;

        const seeded = Array.from({ length: 5 }, (_, index) =>
          JSON.stringify({
            ts: isoAt(baseMs + index * 1_000),
            source: "github",
            outcome: "ignored_202",
            status: 202,
            bodyBytes: 128,
            deliveryId: `seed-${index}`,
          } satisfies WebhookDebugRecord),
        );
        yield* fs.writeFileString(filePath, `${seeded.join("\n")}\n`);

        const beforeStat = yield* fs.stat(filePath);
        const testLayer = makeTestLayer(dir, {
          maxRecords: 5,
          compactAtRecords: 10,
        });

        yield* Effect.gen(function* () {
          const log = yield* WebhookDebugLog;

          // First 4 appends grow the file from 5 -> 9 lines in-place (same inode, no rewrite).
          for (let i = 0; i < 4; i += 1) {
            yield* log.append({
              ts: isoAt(baseMs + (5 + i) * 1_000),
              outcome: "ignored_202",
              status: 202,
              bodyBytes: 128,
              deliveryId: `append-${i}`,
            });
          }

          const midStat = yield* fs.stat(filePath);
          expect(midStat.ino).toEqual(beforeStat.ino);
          const midRecords = yield* readRecords(filePath);
          expect(midRecords.map((r) => r.deliveryId)).toEqual([
            "seed-0",
            "seed-1",
            "seed-2",
            "seed-3",
            "seed-4",
            "append-0",
            "append-1",
            "append-2",
            "append-3",
          ]);

          // The 5th append hits compactAtRecords (10) and compacts atomically back to newest 5.
          yield* log.append({
            ts: isoAt(baseMs + 9 * 1_000),
            outcome: "accepted_202",
            status: 202,
            bodyBytes: 256,
            deliveryId: "append-4",
          });

          const afterRecords = yield* readRecords(filePath);
          expect(afterRecords.map((r) => r.deliveryId)).toEqual([
            "append-0",
            "append-1",
            "append-2",
            "append-3",
            "append-4",
          ]);
        }).pipe(Effect.provide(testLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("serializes concurrent appends without dropping or interleaving lines", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_EPOCH_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-webhook-debug-conc-" });
        const filePath = path.join(dir, "userdata", "github-webhook-debug.ndjson");
        const count = 40;

        const testLayer = makeTestLayer(dir, {
          maxRecords: 100,
          compactAtRecords: 200,
        });

        yield* Effect.gen(function* () {
          const log = yield* WebhookDebugLog;
          yield* Effect.all(
            Array.from({ length: count }, (_, index) =>
              log.append({
                ts: isoAt(FIXED_EPOCH_MS + index),
                outcome: "accepted_202",
                status: 202,
                bodyBytes: 512,
                deliveryId: `concurrent-${index}`,
                bodyPreview: "x".repeat(400),
              }),
            ),
            { concurrency: "unbounded" },
          );
        }).pipe(Effect.provide(testLayer));

        const records = yield* readRecords(filePath);
        expect(records).toHaveLength(count);
        const ids = new Set(records.map((r) => r.deliveryId));
        expect(ids.size).toBe(count);
        for (let i = 0; i < count; i += 1) {
          expect(ids.has(`concurrent-${i}`)).toBe(true);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("compacts expired records once maxAgeMs elapses even at low volume", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_EPOCH_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-webhook-debug-age-" });
        const filePath = path.join(dir, "userdata", "github-webhook-debug.ndjson");
        const maxAgeMs = 10_000;

        const testLayer = makeTestLayer(dir, {
          maxAgeMs,
          maxRecords: 100,
          compactAtRecords: 200,
        });

        yield* Effect.gen(function* () {
          const log = yield* WebhookDebugLog;
          yield* log.append({
            ts: isoAt(FIXED_EPOCH_MS - 1_000),
            outcome: "ignored_202",
            status: 202,
            bodyBytes: 64,
            deliveryId: "old-1",
          });
          // Timestamp > maxAgeMs after boot and > maxAgeMs after old-1 triggers age compaction.
          yield* log.append({
            ts: isoAt(FIXED_EPOCH_MS + maxAgeMs + 2_000),
            outcome: "accepted_202",
            status: 202,
            bodyBytes: 64,
            deliveryId: "fresh-1",
          });
        }).pipe(Effect.provide(testLayer));

        const records = yield* readRecords(filePath);
        expect(records.map((r) => r.deliveryId)).toEqual(["fresh-1"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("repairs a missing trailing newline on boot so later appends stay valid NDJSON", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_EPOCH_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-webhook-debug-nl-" });
        const stateDir = path.join(dir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const filePath = path.join(stateDir, "jira-webhook-debug.ndjson");
        const nowIso = isoAt(FIXED_EPOCH_MS);

        yield* fs.writeFileString(
          filePath,
          JSON.stringify({
            ts: nowIso,
            source: "jira",
            outcome: "ignored_202",
            status: 202,
            bodyBytes: 32,
            deliveryId: "no-nl",
          } satisfies WebhookDebugRecord),
        );

        const testLayer = makeTestLayer(dir, { maxRecords: 10, compactAtRecords: 20 }, "jira");

        yield* Effect.gen(function* () {
          const log = yield* WebhookDebugLog;
          yield* log.append({
            ts: nowIso,
            outcome: "accepted_202",
            status: 202,
            bodyBytes: 32,
            deliveryId: "after-boot",
          });
        }).pipe(Effect.provide(testLayer));

        const records = yield* readRecords(filePath);
        expect(records.map((r) => r.deliveryId)).toEqual(["no-nl", "after-boot"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
