import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createWebThreadOutboxDelivery,
  type WebOutboxDeliveryRuntime,
} from "./threadOutboxDeliveryFork";
import {
  clearWebThreadOutboxEnvironment,
  createMemoryWebOutboxStorage,
  enqueueWebOutboxMessage,
  holdWebOutboxMessage,
  loadWebThreadOutbox,
  removeWebOutboxMessage,
  resetWebThreadOutboxForTest,
  retryWebOutboxMessage,
  saveEditedWebOutboxMessage,
  type WebOutboxStorage,
  type WebQueuedThreadMessageDraftInput,
} from "./threadOutboxFork";

const ENV = EnvironmentId.make("env-1");
const THREAD = ThreadId.make("thread-1");
const THREAD_KEY = `${ENV}:${THREAD}`;
const NOW = "2026-12-25T12:00:00.000Z";

/** Stands in for the server: it answers a command id it has seen with the first outcome. */
function makeServer() {
  const accepted = new Map<string, string>();
  return {
    texts: () => [...accepted.values()],
    accept: (commandId: string, text: string) => {
      if (!accepted.has(commandId)) accepted.set(commandId, text);
    },
  };
}

const lostConnection = () =>
  Object.assign(new Error("Socket closed"), { _tag: "RpcClientError" as const });
const refusal = () =>
  Object.assign(new Error("Invalid payload"), {
    _tag: "OrchestrationDispatchCommandError" as const,
  });

function makeRuntime(overrides: Partial<WebOutboxDeliveryRuntime> = {}): WebOutboxDeliveryRuntime {
  return {
    isEnvironmentConnected: () => true,
    canOperateEnvironment: () => true,
    readShellStatus: () => "live",
    threadExistsInShell: () => true,
    isComposerSendInFlight: () => false,
    prepareAttachments: async () => ({ attachments: [], idMap: new Map() }),
    startTurn: async () => undefined,
    formatFailure: async (error) => (error instanceof Error ? error.message : "Failed"),
    showStranded: () => undefined,
    ...overrides,
  };
}

function enqueue(id: string, extra: Partial<WebQueuedThreadMessageDraftInput> = {}) {
  return enqueueWebOutboxMessage({
    environmentId: ENV,
    threadId: THREAD,
    messageId: MessageId.make(id),
    commandId: CommandId.make(`cmd-${id}`),
    text: id,
    draftText: id,
    attachments: [],
    modelSelection: { instanceId: ProviderInstanceId.make("prov-1"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    titleSeed: id,
    createdAt: "2026-12-25T12:00:00.000Z",
    ...extra,
  });
}

describe("fork thread outbox", () => {
  let storage: WebOutboxStorage;
  let deliveries: Array<ReturnType<typeof createWebThreadOutboxDelivery>> = [];
  const start = (overrides: Partial<WebOutboxDeliveryRuntime> = {}) => {
    const delivery = createWebThreadOutboxDelivery(makeRuntime(overrides));
    deliveries.push(delivery);
    return delivery;
  };
  const stored = async () =>
    [...(await storage.loadMessages())].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  beforeEach(() => {
    vi.setSystemTime(NOW);
    storage = createMemoryWebOutboxStorage();
    resetWebThreadOutboxForTest(storage);
  });

  afterEach(() => {
    for (const delivery of deliveries) delivery.dispose();
    deliveries = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("delivers in order after a reload, with the settings each message was sent with", async () => {
    await enqueue("first", { dispatchMode: "steer" });
    await enqueue("second", { dispatchMode: "queue", runtimeMode: "approval-required" });
    // A reload keeps only what is stored.
    resetWebThreadOutboxForTest(storage);
    await loadWebThreadOutbox();
    const sent: Array<unknown> = [];
    await start({
      startTurn: async ({ text, dispatchMode, runtimeMode }) => {
        sent.push([text, dispatchMode, runtimeMode]);
      },
    }).drainThread(THREAD_KEY);
    expect(sent).toEqual([
      ["first", "steer", "full-access"],
      ["second", "queue", "approval-required"],
    ]);
    expect(await stored()).toEqual([]);
  });

  it("delivers once when the server took the message but its answer got lost", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    const server = makeServer();
    let answers = 0;
    await enqueue("only");
    await enqueue("next");
    const delivery = start({
      startTurn: async ({ commandId, text }) => {
        server.accept(commandId, text);
        answers += 1;
        if (answers === 1) throw lostConnection();
      },
    });
    await delivery.drainThread(THREAD_KEY);
    expect(server.texts()).toEqual(["only"]);
    await vi.runAllTimersAsync();
    expect(answers).toBe(3);
    expect(server.texts()).toEqual(["only", "next"]);
  });

  it("sends a direct send that lost its connection before the message that waited for it", async () => {
    const server = makeServer();
    server.accept("cmd-direct", "direct");
    await enqueue("waited");
    await enqueue("direct", { beforeBacklog: true, dispatchAttempted: true });
    await start({
      startTurn: async ({ commandId, text }) => server.accept(commandId, text),
    }).drainThread(THREAD_KEY);
    expect(server.texts()).toEqual(["direct", "waited"]);
  });

  it("waits while the composer's own send is on its way", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    let sending = true;
    const sent: Array<string> = [];
    await enqueue("second");
    const delivery = start({
      isComposerSendInFlight: () => sending,
      startTurn: async ({ text }) => {
        sent.push(text);
      },
    });
    await delivery.drainThread(THREAD_KEY);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([]);
    sending = false;
    await vi.runAllTimersAsync();
    expect(sent).toEqual(["second"]);
  });

  it("sends once from two windows over the same storage", async () => {
    const held = new Set<string>();
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          name: string,
          _options: unknown,
          work: (lock: object | null) => Promise<unknown>,
        ) => {
          if (held.has(name)) return work(null);
          held.add(name);
          try {
            return await work({});
          } finally {
            held.delete(name);
          }
        },
      },
    });
    const sent: Array<string> = [];
    const startTurn: WebOutboxDeliveryRuntime["startTurn"] = async ({ text }) => {
      await Promise.resolve();
      sent.push(text);
    };
    await enqueue("a");
    await enqueue("b");
    // The second window is a second copy of both modules.
    vi.resetModules();
    const otherOutbox = await import("./threadOutboxFork");
    const otherDelivery = await import("./threadOutboxDeliveryFork");
    otherOutbox.resetWebThreadOutboxForTest(storage);
    await otherOutbox.loadWebThreadOutbox();
    const other = otherDelivery.createWebThreadOutboxDelivery(makeRuntime({ startTurn }));
    deliveries.push(other);
    const own = start({ startTurn });
    await Promise.all([own.drainThread(THREAD_KEY), other.drainThread(THREAD_KEY)]);
    expect(sent).toEqual(["a", "b"]);
    expect(await stored()).toEqual([]);
  });

  it("sends the edited text, and nothing for a deleted message", async () => {
    const sent: Array<string> = [];
    let connected = false;
    const delivery = start({
      isEnvironmentConnected: () => connected,
      startTurn: async ({ text }) => {
        sent.push(text);
      },
    });
    await enqueue("typo");
    await enqueue("unwanted");
    const release = holdWebOutboxMessage(MessageId.make("typo"));
    connected = true;
    await delivery.drainThread(THREAD_KEY);
    expect(sent).toEqual([]);
    await removeWebOutboxMessage(MessageId.make("unwanted"));
    const saved = await saveEditedWebOutboxMessage(MessageId.make("typo"), {
      text: "fixed",
      draftText: "fixed",
    });
    expect(saved._tag).toBe("saved");
    release();
    await delivery.drainThread(THREAD_KEY);
    expect(sent).toEqual(["fixed"]);
  });

  it("keeps a refused message and those behind it until the user retries", async () => {
    const commandIds: Array<string> = [];
    const delivery = start({
      startTurn: async ({ commandId }) => {
        commandIds.push(commandId);
        if (commandIds.length === 1) throw refusal();
      },
    });
    await enqueue("refused");
    await enqueue("behind");
    await delivery.drainThread(THREAD_KEY);
    expect((await stored()).map(({ text, status }) => [text, status])).toEqual([
      ["refused", "failed"],
      ["behind", "queued"],
    ]);
    await retryWebOutboxMessage(MessageId.make("refused"));
    await delivery.drainThread(THREAD_KEY);
    expect(await stored()).toEqual([]);
    // The server remembers a refusal by its id, so the retry needs a new one.
    expect(commandIds[1]).not.toBe("cmd-refused");
  });

  it("keeps the messages of a deleted thread and shows them", async () => {
    const shown: Array<string> = [];
    const sent: Array<string> = [];
    await enqueue("a");
    await enqueue("b");
    await start({
      threadExistsInShell: () => false,
      showStranded: ({ text }) => shown.push(text),
      startTurn: async ({ text }) => {
        sent.push(text);
      },
    }).drainThread(THREAD_KEY);
    expect(sent).toEqual([]);
    expect([...new Set(shown)]).toEqual(["a", "b"]);
    expect((await stored()).map(({ text }) => text)).toEqual(["a", "b"]);
  });

  it("asks before sending a message older than a day, under the id the server may know", async () => {
    const commandIds: Array<string> = [];
    const delivery = start({
      startTurn: async ({ commandId }) => {
        commandIds.push(commandId);
      },
    });
    await enqueue("old", {
      createdAt: "2026-12-24T11:00:00.000Z",
      dispatchAttempted: true,
    });
    await delivery.drainThread(THREAD_KEY);
    expect(commandIds).toEqual([]);
    expect((await stored())[0]).toMatchObject({ status: "failed", attention: "waited-long" });
    await retryWebOutboxMessage(MessageId.make("old"));
    await delivery.drainThread(THREAD_KEY);
    expect(commandIds).toEqual(["cmd-old"]);
  });

  it("returns what it deletes with a removed server", async () => {
    await enqueue("gone");
    await enqueue("kept", { environmentId: EnvironmentId.make("env-2") });
    const cleared = await clearWebThreadOutboxEnvironment(ENV);
    expect(cleared.map(({ text }) => text)).toEqual(["gone"]);
    expect((await stored()).map(({ text }) => text)).toEqual(["kept"]);
  });
});
