// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- abortable delay uses Node's timers/promises. BrowserOperationTimeoutError is a thrown timeout, not an Effect tagged error.
import * as NodeTimersPromises from "node:timers/promises";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PreviewAutomationHost,
  PreviewAutomationResponse,
  PreviewAutomationStreamEvent,
} from "@t3tools/contracts/previewAutomation";
import type { PreviewAutomationHostClaim } from "@t3tools/contracts/previewAutomationHostRpc";

import type { DiscordBotConfig } from "../config.ts";
import { BrowserRuntime, BrowserRuntimeError } from "./BrowserRuntime.ts";

const SUPPORTED_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
  "recordingStart",
  "recordingStop",
] as const;

const MAX_RESPONSE_RESERVE_MS = 1_000;
const MAX_REMEMBERED_CLAIMS = 200;
const RESPONSE_RESERVE_RATIO = 0.1;

export class BrowserOperationTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Browser automation host timed out after ${timeoutMs}ms.`);
    this.name = "BrowserOperationTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

const NON_JSON_RESULT_MESSAGE = "Browser result could not be returned because it is not JSON.";

/**
 * RPC results must survive JSON encoding; Playwright can return Dates, NaN, or class instances.
 * Round-trip before sending so invalid results fail this call instead of killing the host.
 */
export function browserAutomationResult(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded !== "string") {
      throw new BrowserRuntimeError(NON_JSON_RESULT_MESSAGE);
    }
    return JSON.parse(encoded) as unknown;
  } catch (cause) {
    if (cause instanceof BrowserRuntimeError) throw cause;
    throw new BrowserRuntimeError(NON_JSON_RESULT_MESSAGE, { cause });
  }
}

export function browserResponseAfterDeliveryFailure(
  response: PreviewAutomationResponse,
  cause: unknown,
): PreviewAutomationResponse {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return {
    clientId: response.clientId,
    connectionId: response.connectionId,
    requestId: response.requestId,
    ok: false,
    error: {
      _tag: "PreviewAutomationExecutionError",
      message: `Browser result could not be delivered. ${detail}`.slice(0, 500),
    },
  };
}

export function browserOperationDeadlineMs(timeoutMs: number): number {
  const reserve = Math.min(
    MAX_RESPONSE_RESERVE_MS,
    Math.max(1, timeoutMs * RESPONSE_RESERVE_RATIO),
  );
  return Math.max(1, Math.floor(timeoutMs - reserve));
}

export function withBrowserOperationDeadline<A>(
  operation: Promise<A>,
  timeoutMs: number,
  onTimeout: () => void = () => {},
): Promise<A> {
  const deadlineMs = browserOperationDeadlineMs(timeoutMs);
  const controller = new AbortController();
  const timeout = NodeTimersPromises.setTimeout(deadlineMs, undefined, {
    signal: controller.signal,
    ref: false,
  }).then(() => {
    onTimeout();
    throw new BrowserOperationTimeoutError(deadlineMs);
  });
  return Promise.race([operation, timeout]).finally(() => controller.abort());
}

export class BrowserAutomationHost {
  readonly #runtime: BrowserRuntime;
  readonly #clientId: string;
  readonly #environmentId: EnvironmentId;
  #connectionId: PreviewAutomationHostClaim["connectionId"] | null = null;
  /** The server drops claims with the connection; re-sent after re-registering. */
  readonly #claimedThreads = new Set<ThreadId>();

  private constructor(runtime: BrowserRuntime, profile: string, environmentId: EnvironmentId) {
    this.#runtime = runtime;
    this.#clientId = `discord-browser-${profile}`;
    this.#environmentId = environmentId;
  }

  static async launch(
    config: DiscordBotConfig,
    environmentId: EnvironmentId,
  ): Promise<BrowserAutomationHost> {
    if (!config.browserExecutablePath) {
      throw new Error(
        "T3_DISCORD_BROWSER_EXECUTABLE_PATH is required when browser automation is enabled.",
      );
    }
    if (config.browserAllowedOrigins.length === 0) {
      throw new Error(
        "T3_DISCORD_BROWSER_ALLOWED_ORIGINS is required when browser automation is enabled.",
      );
    }
    const runtime = await BrowserRuntime.launch({
      dataDir: config.dataDir,
      profile: config.browserProfile,
      executablePath: config.browserExecutablePath,
      ffmpegPath: config.browserFfmpegPath,
      allowedOrigins: config.browserAllowedOrigins,
      headless: true,
    });
    return new BrowserAutomationHost(runtime, config.browserProfile, environmentId);
  }

  registration(): PreviewAutomationHost {
    return {
      clientId: this.#clientId,
      environmentId: this.#environmentId,
      supportedOperations: [...SUPPORTED_OPERATIONS],
    };
  }

  async consume(event: PreviewAutomationStreamEvent): Promise<PreviewAutomationResponse | null> {
    if (event.type === "connected") {
      this.#connectionId = event.connectionId;
      return null;
    }
    const responseBase = {
      clientId: this.#clientId,
      connectionId: event.connectionId,
      requestId: event.request.requestId,
    } as const;
    let response: PreviewAutomationResponse;
    try {
      const result = browserAutomationResult(
        await withBrowserOperationDeadline(
          this.#runtime.handle(event.request),
          event.request.timeoutMs,
          () => this.#runtime.interrupt(event.request),
        ),
      );
      response = { ...responseBase, ok: true, ...(result === undefined ? {} : { result }) };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Browser automation failed.";
      response = {
        ...responseBase,
        ok: false,
        error: {
          _tag:
            cause instanceof BrowserOperationTimeoutError
              ? "PreviewAutomationTimeoutError"
              : "PreviewAutomationExecutionError",
          message,
        },
      };
    }
    return response;
  }

  claim(threadId: ThreadId): PreviewAutomationHostClaim | null {
    this.#claimedThreads.delete(threadId);
    this.#claimedThreads.add(threadId);
    for (const oldest of this.#claimedThreads) {
      if (this.#claimedThreads.size <= MAX_REMEMBERED_CLAIMS) break;
      this.#claimedThreads.delete(oldest);
    }
    if (this.#connectionId === null) return null;
    return {
      clientId: this.#clientId,
      environmentId: this.#environmentId,
      connectionId: this.#connectionId,
      focused: true,
      threadId,
    };
  }

  /** Claims for every remembered thread on the current connection. */
  reclaims(): ReadonlyArray<PreviewAutomationHostClaim> {
    const connectionId = this.#connectionId;
    if (connectionId === null) return [];
    return [...this.#claimedThreads].map((threadId) => ({
      clientId: this.#clientId,
      environmentId: this.#environmentId,
      connectionId,
      focused: true,
      threadId,
    }));
  }

  close(): Promise<void> {
    return this.#runtime.close();
  }
}
