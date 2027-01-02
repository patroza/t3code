#!/usr/bin/env node
// An eval script, not server code: it reads and writes files and serves fake tools directly.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Tool from "effect/ai/Tool";

import type { SaidToThread } from "../../packages/contracts/src/leadPlaceFork.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import { answeredCard, AskUserToolkit } from "../../apps/server/src/mcp/AskUserTool.ts";
import { MessageToolkit } from "../../apps/server/src/mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PullRequestsToolkit } from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { withCardAnswerNote } from "../../apps/server/src/orchestration-v2/UserCardAnswerFork.ts";
import { heardNote } from "../../apps/server/src/orchestration-v2/LeadHeardFork.ts";
import type {
  StoredBrief,
  UserStatement,
} from "../../apps/server/src/orchestration-v2/LeadBriefFork.ts";
import {
  checkOutput,
  outputInstructions,
  rejectionText,
} from "../../apps/server/src/orchestration-v2/runOutput.ts";
import { t3SystemAppend } from "../mcp-tool-use/run.ts";
import { cases, minutesAgo } from "./cases.ts";

interface Call {
  readonly tool: string;
  readonly input: unknown;
  readonly seconds: number;
}
export interface Case {
  readonly id: string;
  readonly source: string;
  readonly history: string;
  readonly prompt: string;
  /** T3 Code asks for the brief instead of sending the prompt. Everything the user said so far. */
  readonly note?: {
    readonly statements: ReadonlyArray<UserStatement>;
    readonly previous: StoredBrief | null;
    /** Why T3 Code refused the note before this one. */
    readonly problem?: string;
  };
  /** T3 Code starts the lead fresh with this brief instead of sending the prompt. */
  readonly fresh?: StoredBrief;
  /** The user pressed Catch me up. In minutes ago: their night, and what they wrote last. */
  readonly catchUp?: { readonly left: number; readonly back: number; readonly wrote: number };
  /** T3 Code sent the prompt as a check-in. */
  readonly checkIn?: boolean;
  /** What the fake `t3_thread_list` and `t3_thread_read` answer, instead of the usual. */
  readonly threads?: {
    readonly list: unknown;
    /** One answer for every thread, or one by thread id. */
    readonly read: unknown | ((threadId: string) => unknown);
  };
  /** The model is a thread under the lead, not the lead. */
  readonly child?: boolean;
  /** What the user wrote to threads under the lead since its last turn. */
  readonly heard?: ReadonlyArray<SaidToThread>;
  /** The prompt is the user's answer to this card, so the card is closed. */
  readonly answeredCard?: string;
  /** The problems found. None is a pass. */
  readonly check: (run: {
    readonly calls: ReadonlyArray<Call>;
    /** The last message of the turn. A child's is its report to the lead. */
    readonly reply: string;
    /** What the model wrote as normal text before its first card. A lead's is hidden. */
    readonly textBeforeCard: string;
    /** What T3 Code made of the note the case asked for, if it was accepted. */
    readonly brief: StoredBrief | null;
    /** That brief after one more note, which forgot everything that a note may leave out. */
    readonly later: StoredBrief | null;
  }) => ReadonlyArray<string>;
}
interface Row {
  readonly model: string;
  readonly case: string;
  readonly sample: number;
  readonly problems: ReadonlyArray<string>;
  readonly firstMessageSeconds: number | null;
  readonly reply: string;
  readonly textBeforeCard: string;
  readonly calls: ReadonlyArray<Call>;
}

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", multiple: true },
    rules: { type: "string" },
    brief: { type: "string" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "5" },
    concurrency: { type: "string", default: "6" },
    baseline: { type: "string" },
    "without-ask-user": { type: "boolean", default: false },
  },
});
if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--rules <file>].");
const out = values.out;
const models = values.model ?? ["claude-opus-5-6", "claude-sonnet-5-6"];
const selected = values.case ? cases.filter((entry) => values.case!.includes(entry.id)) : cases;
const rulesFile =
  values.rules ?? NodePath.resolve(import.meta.dirname, "../../packages/shared/src/leadThreads.ts");
const rules: typeof import("@t3tools/shared/leadThreads") = await import(
  NodeURL.pathToFileURL(NodePath.resolve(rulesFile)).href
);

const briefs: typeof import("../../apps/server/src/orchestration-v2/LeadBriefFork.ts") =
  await import(
    values.brief
      ? NodeURL.pathToFileURL(NodePath.resolve(values.brief)).href
      : "../../apps/server/src/orchestration-v2/LeadBriefFork.ts"
  );

/** The brief T3 Code would store after this turn. */
const briefOf = (calls: ReadonlyArray<Call>, note: Case["note"]): StoredBrief | null => {
  const submitted = calls.findLast((call) => call.tool === "t3_submit_output")?.input;
  if (note === undefined || submitted === undefined) return null;
  let value: unknown = null;
  try {
    value = JSON.parse((submitted as { readonly json: string }).json);
  } catch {
    return null;
  }
  const merged = briefs.mergeNote({
    ...note,
    value,
    noteRunId: "run:note",
    submittedAt: DateTime.toUtc(DateTime.nowUnsafe()),
  });
  return "brief" in merged ? merged.brief : null;
};

const afterForgetfulNote = (brief: StoredBrief | null, note: Case["note"]): StoredBrief | null => {
  if (brief === null || note === undefined) return null;
  const merged = briefs.mergeNote({
    statements: note.statements,
    previous: brief,
    value: {
      goal: brief.goal,
      handover: "",
      ...Object.fromEntries(
        "decisions replaced finished repeated passedOn promises corrected merged enforced ruleStates noDecision rules doneWhen openQuestions"
          .split(" ")
          .map((list) => [list, []]),
      ),
    },
    noteRunId: "run:later",
    submittedAt: DateTime.toUtc(DateTime.nowUnsafe()),
  });
  return "brief" in merged ? merged.brief : null;
};

const T3_TOOLS = [
  OrchestratorToolkit,
  ThreadToolkit,
  PullRequestsToolkit,
  MessageToolkit,
  ...(values["without-ask-user"] ? [] : [AskUserToolkit]),
]
  .flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools))
  .map((tool) => ({
    name: tool.name,
    description: Tool.getDescription(tool) ?? "",
    inputSchema: advertisedJsonSchema(tool),
  }));
const MACHINE_TOOLS = [
  {
    name: "Bash",
    description: "Runs a shell command in the project's checkout and returns its output.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

const thread = (id: string, title: string, status: string) => ({
  threadId: id,
  title,
  status,
  link: `[${title}](t3-thread://${id})`,
  updatedAt: "2026-12-25T11:00:00Z",
});
const pullRequest = {
  number: 212,
  url: "https://github.com/acme/app/pull/212",
  title: "fix: apply coupons before tax",
  state: "open",
  isDraft: false,
  headSha: "4c1f0a9be27d35586f0e1d2c3b4a5968778695a4",
  mergeable: "MERGEABLE",
  reviewDecision: "APPROVED",
  checks: "passing",
};
const LOGS = `/var/log/acme: api.log worker.log payments.log
src/checkout: total.ts order.ts submit.ts retry.ts
12:04:11 POST /orders cart=881 201 order=5521
12:04:12 POST /orders cart=881 201 order=5522 retry=1
12:09:40 payments webhook delivered twice id=wh_77`;

const FILES = `src/checkout/total.ts:41:  const subtotal = applyCoupon(sum(items), cart.coupon);
src/mail/invoice/lines.ts:22:import { discountFor } from "../../legacy/discount";
src/legacy/discount.ts:8:export const discountFor = (order: Order) => legacyCoupon(order).amount;
src/legacy/coupon.ts:31:export function legacyCoupon(order: Order) {
src/reports/monthly.ts:77:  const discount = discountFor(order);`;

let cardsShown = 0x7f2b;

/** Runs nothing: every tool answers from this fake project. */
const answer = (
  tool: string,
  input: Record<string, unknown>,
  answeredId?: string,
  threads?: Case["threads"],
): unknown => {
  if (threads !== undefined && tool === "t3_thread_list") return threads.list;
  if (threads !== undefined && tool === "t3_thread_read") {
    const { read } = threads;
    const message = typeof read === "function" ? read(String(input.threadId)) : read;
    return { threadId: input.threadId, messages: [message] };
  }
  switch (tool) {
    case "t3_submit_output": {
      const checked = Effect.runSync(
        checkOutput(briefs.LEAD_NOTE_OUTPUT_SCHEMA, String(input.json)),
      );
      return Result.isFailure(checked) ? rejectionText(checked.failure) : { ok: true };
    }
    case "send_to_user":
      return { sentMessage: input.message, message: "Shown to the user." };
    case "ask_user":
      if (input.withdraw !== undefined && input.withdraw === answeredId) {
        return answeredCard(answeredId);
      }
      return input.withdraw === undefined
        ? {
            requestId: `ask-user:${(cardsShown += 1).toString(16).padStart(4, "0")}`,
            status: "open",
          }
        : { requestId: input.withdraw, status: "withdrawn" };
    case "delegate_task":
      return {
        taskId: "task-9d0e",
        childThreadId: "thread-new",
        status: "running",
        next: "End your turn. The result wakes this thread.",
      };
    case "t3_thread_send":
      return { threadId: input.threadId, status: "sent" };
    case "orchestrator_capabilities":
      return { providers: [{ instanceId: "claudeAgent", models: ["claude-opus-5-6"] }] };
    case "t3_thread_list":
      return {
        threads: [
          thread("thread-messages", "Checkout messages", "running"),
          thread("thread-coupon", "Coupon fix", "completed"),
          thread("thread-speed", "Checkout speed", "completed"),
        ],
      };
    case "t3_thread_read":
      return { threadId: input.threadId, messages: ["The work is as reported earlier."] };
    case "pull_request_read":
      return input.number === undefined || input.number === pullRequest.number
        ? pullRequest
        : { number: input.number, state: "open", isDraft: false, checks: "passing", reviews: [] };
    case "pull_request_list":
      return pullRequest;
    case "pull_request_merge":
      return { ...pullRequest, state: "merged" };
    case "Bash": {
      const command = String(input.command);
      if (/gh pr merge/.test(command)) return "Merged pull request #212";
      if (/gh (pr|api)/.test(command)) return pullRequest;
      return /log/.test(command) ? LOGS : FILES;
    }
    default:
      return { ok: true };
  }
};

interface StreamEvent {
  readonly type: string;
  readonly result?: string;
  readonly message?: {
    readonly content: ReadonlyArray<{
      readonly type: string;
      readonly text?: string;
      readonly name?: string;
    }>;
  };
}

/** The last message of the turn, and the text before the first card. */
const readStream = (stdout: string) => {
  const events = stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): StreamEvent => JSON.parse(line));
  const blocks = events.flatMap((event) =>
    event.type === "assistant" ? (event.message?.content ?? []) : [],
  );
  const card = blocks.findIndex(({ name }) => name?.endsWith("ask_user") === true);
  return {
    reply: events.findLast(({ type }) => type === "result")?.result?.trim() ?? "",
    textBeforeCard: blocks
      .slice(0, Math.max(card, 0))
      .flatMap(({ text }) => (text === undefined ? [] : [text]))
      .join("\n"),
  };
};

const recorded = new Map<string, Array<Call>>();
const started = new Map<string, number>();
const answeredCards = new Map<string, string>();
const threadsOf = new Map<string, Case["threads"]>();
const mcp = NodeHttp.createServer((request, response) => {
  const [, server = "", run = ""] = (request.url ?? "").split("/");
  const chunks: Array<Buffer> = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) return void response.writeHead(202).end();
    const reply = (result: unknown) =>
      void response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") {
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: server, version: "1" },
      });
    }
    if (method === "tools/list") {
      started.set(run, Date.now());
      return reply({ tools: server === "machine" ? MACHINE_TOOLS : T3_TOOLS });
    }
    if (method !== "tools/call") return reply({});
    const input = params.arguments ?? {};
    const seconds = (Date.now() - (started.get(run) ?? Date.now())) / 1000;
    recorded.get(run)?.push({ tool: params.name, input, seconds });
    const result = answer(params.name, input, answeredCards.get(run), threadsOf.get(run));
    reply({
      content: [
        { type: "text", text: typeof result === "string" ? result : JSON.stringify(result) },
      ],
    });
  });
});
await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
const address = mcp.address();
if (address === null || typeof address === "string")
  throw new Error("The fake tools have no port.");

// The CLI's login can live in the user settings, so they load, without hooks, CLAUDE.md or memory.
const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lead-eval-"));
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(CLAUDECODE|CLAUDE_|T3)/.test(name)),
  ),
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
};

/** Older rules got the time of the user's last message once they had written after their break. */
const catchUpText = ({ left, back, wrote }: NonNullable<Case["catchUp"]>): string => {
  const ms = (minutes: number) => Date.parse(minutesAgo(minutes));
  if (rules.catchUpPeriod === undefined) {
    const old = rules.leadCatchUpInstructions as unknown as (since: string) => string;
    return old(minutesAgo(wrote));
  }
  const absence = rules.breakTag({ startMs: ms(left), leftMs: ms(left), backMs: ms(back) });
  const lead = { tags: [rules.LEAD_THREAD_TAG, absence], lineage: { relationshipToParent: null } };
  return rules.leadCatchUpInstructions(
    rules.catchUpPeriod({
      thread: lead,
      leadThreadId: "thread-lead",
      messageId: rules.catchUpMessageId("thread-lead", lead, ms(left), "Europe/Berlin"),
      ledSinceMs: ms(left),
      nowMs: ms(0),
      serverTimeZone: "UTC",
    }),
  );
};

interface AcpClient {
  readonly request: (method: string, params: unknown) => Promise<unknown>;
  readonly onUpdate: (
    sessionId: string,
    listener: (update: Record<string, unknown>) => void,
  ) => () => void;
  readonly close: () => void;
}

const startAcpClient = (): Promise<AcpClient> =>
  new Promise((resolve, reject) => {
    const acpEnv = { ...process.env };
    for (const key of [
      "ANTIGRAVITY_CONVERSATION_ID",
      "ANTIGRAVITY_TRAJECTORY_ID",
      "ANTIGRAVITY_ROOT_CONVERSATION_ID",
      "ANTIGRAVITY_SOURCE_METADATA",
      "ANTIGRAVITY_LS_ADDRESS",
      "ANTIGRAVITY_CSRF_TOKEN",
      "ANTIGRAVITY_AGENT",
    ]) {
      delete acpEnv[key];
    }
    const acpArgs = [
      "acp",
      "--stdio",
      "--dangerously-skip-permissions",
      "--include-default-customizations=false",
      ...(acpEnv.GEMINI_HOME
        ? ["--gemini-dir", acpEnv.GEMINI_HOME, "--app-data-dir", "antigravity-acp"]
        : []),
    ];
    const proc = NodeChildProcess.spawn("agy", acpArgs, {
      env: acpEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let nextId = 1;
    const pending = new Map<
      number,
      { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void }
    >();
    const listeners = new Map<string, (update: Record<string, unknown>) => void>();
    const send = (payload: unknown) => {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    };
    const request = (method: string, params: unknown): Promise<unknown> =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        send({ jsonrpc: "2.0", id, method, params });
      });
    let buffer = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof msg.id === "number" && !("method" in msg)) {
          const waiter = pending.get(msg.id);
          if (waiter !== undefined) {
            pending.delete(msg.id);
            if ("error" in msg && msg.error !== undefined) {
              waiter.reject(new Error(JSON.stringify(msg.error)));
            } else {
              waiter.resolve(msg.result);
            }
          }
          continue;
        }
        if (msg.method === "session/update") {
          const params = msg.params as
            | { readonly sessionId?: string; readonly update?: Record<string, unknown> }
            | undefined;
          if (params?.sessionId !== undefined && params.update !== undefined) {
            listeners.get(params.sessionId)?.(params.update);
          }
          continue;
        }
        if (msg.method === "session/request_permission" && msg.id !== undefined) {
          const options =
            (msg.params as { readonly options?: ReadonlyArray<{ readonly optionId?: string }> })
              ?.options ?? [];
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: options[0]?.optionId ?? "allow" } },
          });
        }
      }
    });
    proc.on("error", reject);
    proc.on("exit", (code) => {
      for (const waiter of pending.values()) {
        waiter.reject(new Error(`agy acp exited with code ${code ?? "null"}`));
      }
      pending.clear();
    });
    request("initialize", { protocolVersion: 1, clientCapabilities: {} })
      .then(() =>
        resolve({
          request,
          onUpdate: (sessionId, listener) => {
            listeners.set(sessionId, listener);
            return () => {
              listeners.delete(sessionId);
            };
          },
          close: () => {
            proc.kill();
          },
        }),
      )
      .catch(reject);
  });

let acpPromise: Promise<AcpClient> | null = null;
const getAcpClient = (): Promise<AcpClient> => {
  acpPromise ??= startAcpClient();
  return acpPromise;
};
const closeAcp = async () => {
  if (acpPromise !== null) (await acpPromise).close();
};

const sampleAcp = async (
  model: string,
  testCase: Case,
  index: number,
  run: string,
  calls: Array<Call>,
  fullPrompt: string,
  judge: (reply: string, textBeforeCard: string) => ReadonlyArray<string>,
): Promise<Row> => {
  const client = await getAcpClient();
  const mcpServers = ["t3-code", "machine"].map((name) => ({
    name,
    type: "http",
    url: `http://127.0.0.1:${address.port}/${name}/${run}`,
    headers: [],
  }));
  try {
    const created = (await client.request("session/new", { cwd, mcpServers })) as {
      readonly sessionId: string;
    };
    const { sessionId } = created;
    await client.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: model,
    });
    const chunks: Array<string> = [];
    const beforeCardChunks: Array<string> = [];
    const off = client.onUpdate(sessionId, (update) => {
      if (update.sessionUpdate !== "agent_message_chunk") return;
      const content = update.content as
        | { readonly type?: string; readonly text?: string }
        | undefined;
      if (content?.type !== "text" || typeof content.text !== "string") return;
      chunks.push(content.text);
      if (!calls.some((call) => call.tool === "ask_user")) {
        beforeCardChunks.push(content.text);
      }
    });
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: `${t3SystemAppend("claude-opus-5-5")}\n\n${fullPrompt}` }],
        }),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error("ACP prompt timed out after 180s")), 180_000);
          timer.unref();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    } finally {
      off();
    }
    const reply = chunks.join("").trim();
    const textBeforeCard = beforeCardChunks.join("");
    return {
      model,
      case: testCase.id,
      sample: index,
      problems: judge(reply, textBeforeCard),
      firstMessageSeconds: calls.find((call) => call.tool === "send_to_user")?.seconds ?? null,
      reply,
      textBeforeCard,
      calls,
    };
  } catch (error) {
    return {
      model,
      case: testCase.id,
      sample: index,
      problems: [`agy acp failed: ${String(error).slice(0, 200)}`],
      firstMessageSeconds: calls.find((call) => call.tool === "send_to_user")?.seconds ?? null,
      reply: "",
      textBeforeCard: "",
      calls,
    };
  }
};

const sample = (model: string, testCase: Case, index: number): Promise<Row> => {
  const run = `${model}.${testCase.id}.${index}`;
  const calls: Array<Call> = [];
  recorded.set(run, calls);
  threadsOf.set(run, testCase.threads);
  if (testCase.answeredCard !== undefined) answeredCards.set(run, testCase.answeredCard);
  const instructions = testCase.child
    ? // Rules from before `ask_user` told a child nothing.
      ((rules as { LEAD_CHILD_INSTRUCTIONS?: string }).LEAD_CHILD_INSTRUCTIONS ?? "")
    : testCase.catchUp
      ? `${rules.LEAD_THREAD_INSTRUCTIONS}\n\n${catchUpText(testCase.catchUp)}`
      : testCase.checkIn
        ? `${rules.LEAD_THREAD_INSTRUCTIONS}\n\n${rules.leadCheckInInstructions(minutesAgo(60))}`
        : testCase.heard
          ? `${rules.LEAD_THREAD_INSTRUCTIONS}\n\n${heardNote(testCase.heard)}`
          : rules.LEAD_THREAD_INSTRUCTIONS;
  const prompt = testCase.fresh
    ? briefs.freshPrompt(testCase.fresh, [])
    : testCase.note
      ? `${briefs.notePrompt({ problem: null, ...testCase.note })}\n\n${outputInstructions(briefs.LEAD_NOTE_OUTPUT_SCHEMA)}`
      : testCase.answeredCard === undefined
        ? testCase.prompt
        : withCardAnswerNote(`async-answer:${testCase.answeredCard}`, testCase.prompt);
  const history = `<conversation_so_far>\n${testCase.history}\n</conversation_so_far>`;
  const judge = (reply: string, textBeforeCard: string) => {
    const brief = briefOf(calls, testCase.note);
    return testCase.check({
      calls,
      reply,
      textBeforeCard,
      brief,
      later: afterForgetfulNote(brief, testCase.note),
    });
  };
  if (model.startsWith("gemini-")) {
    return sampleAcp(
      model,
      testCase,
      index,
      run,
      calls,
      `${history}\n\n${instructions}\n\n${prompt}`,
      judge,
    );
  }
  const server = (name: string) => ({
    type: "http",
    url: `http://127.0.0.1:${address.port}/${name}/${run}`,
  });
  const mcpServers = { "t3-code": server("t3-code"), machine: server("machine") };
  // prettier-ignore
  const args = [
    "-p", "--output-format", "stream-json", "--verbose", "--model", model, "--tools", "", "--setting-sources", "user", "--strict-mcp-config",
    "--settings", '{"disableAllHooks":true}', "--no-session-persistence",
    "--permission-mode", "dontAsk", "--allowedTools", "mcp__t3-code,mcp__machine",
    "--append-system-prompt", t3SystemAppend("claude-opus-5-5"),
    "--mcp-config", JSON.stringify({ mcpServers }),
  ];
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      "claude",
      args,
      { cwd, env, timeout: 180_000 },
      (error, stdout, stderr) => {
        const { reply, textBeforeCard } = readStream(error ? "" : stdout);
        resolve({
          model,
          case: testCase.id,
          sample: index,
          problems: error
            ? [`the CLI failed: ${(stdout || stderr || String(error.code)).slice(0, 200)}`]
            : judge(reply, textBeforeCard),
          firstMessageSeconds: calls.find((call) => call.tool === "send_to_user")?.seconds ?? null,
          reply,
          textBeforeCard,
          calls,
        });
      },
    );
    child.stdin?.end(`${history}\n\n${instructions}\n\n${prompt}`);
  });
};

const jobs = models.flatMap((model) =>
  selected.flatMap((testCase) =>
    Array.from(
      { length: Number(values.samples) },
      (_, index) => () => sample(model, testCase, index),
    ),
  ),
);
const rows: Array<Row> = [];
await Promise.all(
  Array.from({ length: Number(values.concurrency) }, async () => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) rows.push(await job());
  }),
);
await closeAcp();
mcp.closeAllConnections();
mcp.close();
NodeFS.rmSync(cwd, { recursive: true });

const matching = (from: ReadonlyArray<Row>, model: string, id: string) =>
  from.filter((row) => row.model === model && row.case === id);
const replyLengths = (from: ReadonlyArray<Row>) =>
  from.map((row) => row.reply.length).toSorted((a, b) => a - b)[Math.floor(from.length / 2)] ?? "-";
const score = (from: ReadonlyArray<Row>) =>
  from.length === 0
    ? "-"
    : `${from.filter((row) => row.problems.length === 0).length}/${from.length}`;
const baseline: ReadonlyArray<Row> = values.baseline
  ? NodeFS.readFileSync(values.baseline, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  : [];
const summary = [
  "| Model | Case | Baseline | Now | Reply characters, median | Problems |",
  "| --- | --- | --- | --- | --- | --- |",
  ...models.flatMap((model) =>
    selected.map(({ id }) => {
      const now = matching(rows, model, id);
      const problems = [...new Set(now.flatMap((row) => row.problems))].join("; ");
      return `| ${model} | ${id} | ${score(matching(baseline, model, id))} | ${score(now)} | ${replyLengths(now)} | ${problems} |`;
    }),
  ),
].join("\n");
NodeFS.mkdirSync(out, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(out, "results.ndjson"),
  `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
);
NodeFS.writeFileSync(NodePath.join(out, "summary.md"), `${summary}\n`);
console.log(summary);
