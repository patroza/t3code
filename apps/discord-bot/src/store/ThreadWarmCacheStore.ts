import {
  integrationThreadView,
  type IntegrationThreadView as OrchestrationThread,
} from "@t3tools/shared/integrationThreadView";
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-random, effecttsgo/global-date-in-effect, effecttsgo/global-json-in-effect -- fork integration code written against the earlier Effect diagnostics; parses and writes untyped JSON payloads directly; uses Node built-ins at the process boundary; plain wall-clock timestamps outside the Effect clock
/**
 * Persist the native V2 projection and sequence so Discord resumes after restart without refetching the full HTTP tip.
 * Cache files use atomic writes under `$dataDir/thread-cache`, beside `links.json`.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export const THREAD_WARM_CACHE_VERSION = 2 as const;

export const WarmThreadCacheDocument = Schema.Struct({
  version: Schema.Literal(THREAD_WARM_CACHE_VERSION),
  threadId: Schema.String,
  snapshotSequence: Schema.Number,
  lastFinalizedAssistantId: Schema.NullOr(Schema.String),
  /** ISO timestamp of last successful write. */
  updatedAt: Schema.String,
  /**
   * Full OrchestrationThread JSON. Intentionally not Schema-validated field-by-field
   * (contracts evolve); structural checks happen in parseWarmThreadCacheDocument.
   */
  projection: Schema.Unknown,
});
export type WarmThreadCacheDocument = typeof WarmThreadCacheDocument.Type;

export type WarmThreadCacheEntry = {
  readonly threadId: ThreadId;
  readonly snapshotSequence: number;
  readonly lastFinalizedAssistantId: string | null;
  readonly updatedAt: string;
  readonly thread: OrchestrationThread;
  readonly projection: OrchestrationV2ThreadProjection;
};

const encodeProjection = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadProjection));
const decodeProjection = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjection),
);

const decodeDocument = Schema.decodeUnknownSync(WarmThreadCacheDocument);

function expandHome(path: string): string {
  if (path === "~") return NodeOS.homedir();
  if (path.startsWith("~/")) return NodePath.join(NodeOS.homedir(), path.slice(2));
  return path;
}

function safeThreadFileName(threadId: string): string {
  // Thread ids are UUIDs / opaque tokens; strip path separators just in case.
  return `${threadId.replaceAll(/[/\\]/gu, "_")}.json`;
}

export function parseWarmThreadCacheDocument(raw: unknown): WarmThreadCacheEntry | null {
  try {
    const doc = decodeDocument(raw);
    const projection = decodeProjection(doc.projection);
    if (projection.thread.id !== doc.threadId) return null;
    const thread = integrationThreadView(projection);
    if (!Number.isFinite(doc.snapshotSequence) || doc.snapshotSequence < 0) return null;
    return {
      threadId: doc.threadId as ThreadId,
      snapshotSequence: doc.snapshotSequence,
      lastFinalizedAssistantId: doc.lastFinalizedAssistantId,
      updatedAt: doc.updatedAt,
      thread,
      projection,
    };
  } catch {
    return null;
  }
}

/**
 * Whether a warm cache entry can seed subscribe without HTTP.
 * Requires a finite sequence (same bar as dual-cursor afterSequence).
 */
export function canResumeFromWarmThreadCache(entry: WarmThreadCacheEntry | null): boolean {
  return entry !== null && Number.isFinite(entry.snapshotSequence) && entry.snapshotSequence >= 0;
}

async function atomicWriteFile(filePath: string, contents: string): Promise<void> {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    dir,
    `.${NodePath.basename(filePath)}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  await NodeFSP.writeFile(tempPath, contents, { mode: 0o600 });
  await NodeFSP.rename(tempPath, filePath);
}

export interface ThreadWarmCacheStoreService {
  readonly load: (threadId: ThreadId | string) => Effect.Effect<WarmThreadCacheEntry | null>;
  readonly save: (input: {
    readonly threadId: ThreadId | string;
    readonly snapshotSequence: number;
    readonly projection: OrchestrationV2ThreadProjection;
    readonly lastFinalizedAssistantId?: string | null;
  }) => Effect.Effect<void>;
  readonly remove: (threadId: ThreadId | string) => Effect.Effect<void>;
}

export class ThreadWarmCacheStore extends Context.Service<
  ThreadWarmCacheStore,
  ThreadWarmCacheStoreService
>()("@t3tools/discord-bot/store/ThreadWarmCacheStore") {}

export const makeThreadWarmCacheStore = Effect.fn("ThreadWarmCacheStore.makeThreadWarmCacheStore")(
  function* (dataDirRaw: string) {
    const dataDir = expandHome(dataDirRaw);
    const cacheDir = NodePath.join(dataDir, "thread-cache");
    yield* Effect.promise(() => NodeFSP.mkdir(cacheDir, { recursive: true, mode: 0o700 }));
    const writeLock = yield* Semaphore.make(1);

    const pathFor = (threadId: string) => NodePath.join(cacheDir, safeThreadFileName(threadId));

    return ThreadWarmCacheStore.of({
      load: Effect.fn("ThreadWarmCacheStore.load")((threadId) =>
        Effect.tryPromise({
          try: async () => {
            const raw = await NodeFSP.readFile(pathFor(String(threadId)), "utf8");
            return parseWarmThreadCacheDocument(JSON.parse(raw) as unknown);
          },
          catch: () => null as WarmThreadCacheEntry | null,
        }).pipe(Effect.orElseSucceed(() => null)),
      ),

      save: Effect.fn("ThreadWarmCacheStore.save")((input) =>
        writeLock.withPermit(
          Effect.gen(function* () {
            if (!Number.isFinite(input.snapshotSequence) || input.snapshotSequence < 0) {
              return;
            }
            const doc: WarmThreadCacheDocument = {
              version: THREAD_WARM_CACHE_VERSION,
              threadId: String(input.threadId),
              snapshotSequence: input.snapshotSequence,
              lastFinalizedAssistantId: input.lastFinalizedAssistantId ?? null,
              updatedAt: new Date().toISOString(),
              projection: yield* encodeProjection(input.projection).pipe(Effect.orDie),
            };
            const body = `${JSON.stringify(doc)}\n`;
            // The filesystem promise outlives cancellation; await its rename before releasing
            // the lock or letting bridge shutdown release this cache directory.
            yield* Effect.promise(() => atomicWriteFile(pathFor(String(input.threadId)), body));
          }).pipe(Effect.uninterruptible),
        ),
      ),

      remove: Effect.fn("ThreadWarmCacheStore.remove")((threadId) =>
        writeLock.withPermit(
          Effect.tryPromise({
            try: () => NodeFSP.unlink(pathFor(String(threadId))),
            catch: () => undefined,
          }).pipe(
            Effect.asVoid,
            Effect.orElseSucceed(() => undefined),
            Effect.asVoid,
            Effect.uninterruptible,
          ),
        ),
      ),
    });
  },
);

export const layer = (dataDir: string) =>
  Layer.effect(ThreadWarmCacheStore, makeThreadWarmCacheStore(dataDir));
