import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityProfileMcpPollSchedule,
  readAntigravityProfileMcpNames,
} from "./AntigravityAcpSupport.ts";

/** The first prompt waits at most this long for the profile's MCP servers. */
const FIRST_PROMPT_LIMIT_MS = 10_000;
/** How long a server that missed the first prompt is still timed and named to later prompts. */
const LATE_SERVER_LIMIT = "60 seconds";

const McpStates = Schema.Struct({
  states: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        spec: Schema.Struct({ serverName: Schema.String }),
        status: Schema.String,
      }),
    ),
  ),
});

const SETTLED_STATUSES = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);

/** The servers that have settled, or why agy did not say. */
type McpCheck =
  | { readonly settled: ReadonlySet<string> }
  | { readonly settled?: never; readonly refusal: string; readonly final?: boolean };

const checkMcpServers = Effect.fn("checkAntigravityMcpServers")(function* (
  logFile: string,
  csrfToken?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const log = yield* fs.readFileString(logFile).pipe(Effect.orElseSucceed(() => undefined));
  // This agy does not log where T3 asked, so there is never anything to wait for.
  if (log === undefined) return { refusal: "no log file", final: true } satisfies McpCheck;
  const port = Number(
    /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m.exec(
      log,
    )?.[1],
  );
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { refusal: "no port in its log" } satisfies McpCheck;
  }
  return yield* HttpClient.post(
    `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`,
    {
      headers: {
        "Connect-Protocol-Version": "1",
        ...(csrfToken === undefined ? {} : { "x-antigravity-csrf-token": csrfToken }),
      },
      body: HttpBody.text("{}", "application/json"),
    },
  ).pipe(
    Effect.flatMap((response): Effect.Effect<McpCheck, unknown> =>
      response.status === 200
        ? HttpClientResponse.schemaBodyJson(McpStates)(response).pipe(
            Effect.map(({ states = [] }) => ({
              settled: new Set(
                states
                  .filter(({ status }) => SETTLED_STATUSES.has(status))
                  .map(({ spec }) => spec.serverName),
              ),
            })),
          )
        : Effect.succeed({ refusal: `HTTP ${response.status}` }),
    ),
    Effect.orElseSucceed((): McpCheck => ({ refusal: "no usable answer" })),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provide(FetchHttpClient.layer),
  );
});

// How long each profile's servers last took, so one that never makes the limit holds up one
// prompt per T3 process instead of the first prompt of every agy process.
const lastSettledMs = new Map<string, number>();

// agy fixes a turn's tools when the turn starts, and declares `call_mcp_tool` only if a server with
// lazy tools was connected by then, whatever the model.
const missingServersNote = (names: ReadonlyArray<string>) =>
  [
    `[T3 Code] These configured MCP servers may not be connected yet: ${names.join(", ")}.`,
    "Their tools are missing from this turn, but the servers are not lost: the first turn that starts after they connect has them.",
    "If you have the tool `call_mcp_tool`, it also reaches them during this turn once they connect (`ServerName` is the name above); if a call fails, do other work first and try again.",
    "If you do not have it, they stay out of reach until the next turn: do what you can without them, and say which one you still need.",
  ].join(" ");

/** Waits for one agy process's profile MCP servers and tells its prompts which are missing. */
export const makeAntigravityMcpStartup = (scope: Scope.Scope, limitMs = FIRST_PROMPT_LIMIT_MS) => {
  const none = (): ReadonlyArray<string> => [];
  let missingNow = none;
  let noteOnce = false;

  const waitForAntigravityProfileMcpServers = Effect.fn("waitForAntigravityMcpServers")(function* (
    profileDirectory: string,
    logFile: string,
    csrfToken?: string,
  ) {
    const names = yield* readAntigravityProfileMcpNames(profileDirectory);
    if (names.length === 0) return;
    const startedAt = yield* Clock.currentTimeMillis;
    const key = (name: string) => `${profileDirectory}\0${name}`;
    const awaited = names.filter((name) => (lastSettledMs.get(key(name)) ?? 0) <= limitMs);
    let refusal: string | undefined = "no answer yet";
    let gaveUp = false;
    let settled: ReadonlySet<string> = new Set();
    const check = checkMcpServers(logFile, csrfToken).pipe(
      Effect.flatMap((result) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          refusal = result.settled === undefined ? result.refusal : undefined;
          if (result.settled === undefined) {
            gaveUp = result.final === true;
            return;
          }
          for (const name of names) {
            if (result.settled.has(name) && !settled.has(name)) {
              lastSettledMs.set(key(name), now - startedAt);
            }
          }
          settled = result.settled;
        }),
      ),
    );
    const isMissing = (name: string) => !settled.has(name);
    const poll = (servers: ReadonlyArray<string>) =>
      check.pipe(
        Effect.repeat({
          schedule: antigravityProfileMcpPollSchedule,
          while: () => !gaveUp && (refusal !== undefined || servers.some(isMissing)),
        }),
      );

    yield* poll(awaited).pipe(Effect.timeoutOption(limitMs));
    const missing = names.filter(isMissing);
    if (missing.length === 0) return;
    missingNow = () => names.filter(isMissing);
    yield* Effect.logWarning("antigravity.first-prompt-without-mcp-servers", {
      servers: missing,
      waitedMs: (yield* Clock.currentTimeMillis) - startedAt,
      ...(refusal === undefined ? {} : { statusCheck: refusal }),
    });
    // An unanswered check says nothing about how slow a server is.
    if (refusal !== undefined) {
      noteOnce = true;
      return;
    }
    for (const name of missing) lastSettledMs.set(key(name), Number.POSITIVE_INFINITY);
    yield* poll(names).pipe(
      Effect.timeoutOption(LATE_SERVER_LIMIT),
      Effect.ensuring(Effect.sync(() => (missingNow = none))),
      Effect.forkIn(scope),
    );
  });

  /** Adds the note while T3 sees a server missing, unless the prompt is a slash command. */
  const withMcpNote = (payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">) => {
    const first = payload.prompt[0];
    const missing = missingNow();
    if (missing.length === 0 || (first?.type === "text" && first.text.startsWith("/"))) {
      return payload;
    }
    const note = missingServersNote(missing);
    if (noteOnce) missingNow = none;
    return { ...payload, prompt: [...payload.prompt, { type: "text" as const, text: note }] };
  };

  return { waitForAntigravityProfileMcpServers, withMcpNote };
};
