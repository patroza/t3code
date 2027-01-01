// oxlint-disable t3code/no-mock-soup-in-tests -- the fake socket is the only replaced layer; this test guards the fork entries against upstream merges
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, MessageId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { FAMILY_MOVE_WS_METHODS } from "@t3tools/contracts/familyMoveRpc";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import "~/index.css";
import { useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { leadThreads } from "~/state/leadThreads";
import { threadHandoffDialog } from "~/state/threadHandoff";
import {
  createMemoryWebOutboxStorage,
  resetWebThreadOutboxForTest,
  webOutboxByThreadKeyAtom,
  type WebQueuedThreadMessage,
} from "~/state/threadOutboxFork";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { closeLeadQuickAdd, QUICK_ADD_DRAFT } from "./quickAddActions";

const server = vi.hoisted(() => ({
  leadThreads: true,
  messages: [] as ReadonlyArray<OrchestrationV2ConversationMessage>,
  isWorking: false,
  handoff: undefined as OrchestrationV2ThreadHandoff | undefined,
}));

// The fake socket, on a server with lead threads where "lead" and "lead-two" lead.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, { LEAD_THREAD_TAG }, Layer, StreamModule] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("@t3tools/shared/leadThreads"),
      import("effect/Layer"),
      import("effect/Stream"),
    ]);
    const withMoves = (environment: unknown) => {
      const known = environment as { readonly capabilities: object };
      return {
        ...known,
        capabilities: { ...known.capabilities, peerLinks: true, familyMove: true },
      };
    };
    const withFlag = <T extends object>(config: T) => ({
      ...config,
      featureFlags: { leadThreads: server.leadThreads },
      ...("environment" in config ? { environment: withMoves(config.environment) } : {}),
    });
    const withFlagEvent = (event: ServerConfigStreamEvent) =>
      event.type === "snapshot" ? { ...event, config: withFlag(event.config) } : event;
    const withTags = (item: OrchestrationV2ShellStreamItem) =>
      item.kind === "snapshot"
        ? {
            ...item,
            snapshot: {
              ...item.snapshot,
              threads: item.snapshot.threads.map((thread) => ({
                ...thread,
                ...(thread.id.startsWith("lead") ? { tags: [LEAD_THREAD_TAG] } : {}),
                ...(server.isWorking ? { status: "running" as const } : {}),
                ...(server.handoff === undefined ? {} : { handoff: server.handoff }),
              })),
            },
          }
        : item;
    const withMessages = (item: OrchestrationV2ThreadStreamItem) =>
      item.kind === "snapshot"
        ? { ...item, projection: { ...item.projection, messages: [...server.messages] } }
        : item;
    const connect: FakeDriver["connect"] = (entry) =>
      fakeDriver.connect(entry).pipe(
        Effect.map((lease) => ({
          ...lease,
          session: {
            ...lease.session,
            initialConfig: lease.session.initialConfig.pipe(Effect.map(withFlag)),
            subscribeServerConfig: (...args) =>
              lease.session.subscribeServerConfig(...args).pipe(StreamModule.map(withFlagEvent)),
            client: new Proxy(lease.session.client, {
              get: (client, method, receiver) => {
                const call = Reflect.get(client, method, receiver);
                if (method === ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
                  return (input: unknown) =>
                    (call(input) as Stream.Stream<OrchestrationV2ThreadStreamItem>).pipe(
                      StreamModule.map(withMessages),
                    );
                }
                return method === ORCHESTRATION_V2_WS_METHODS.subscribeShell
                  ? (input: unknown) =>
                      (call(input) as Stream.Stream<OrchestrationV2ShellStreamItem>).pipe(
                        StreamModule.map(withTags),
                      )
                  : call;
              },
            }),
          },
        })),
      );
    return {
      ...actual,
      layer: Layer.succeed(actual.ConnectionDriver, { ...fakeDriver, connect }),
    };
  },
);

const menuItem = (name: string) => page.getByRole("menuitem", { name, exact: true });

async function openRowMenu(id: string) {
  const row = await vi.waitFor(() => {
    const found = document.querySelector(`[data-thread-item$="${id}"]`);
    if (!found) throw new Error(`No row for ${id}`);
    return found;
  });
  await userEvent.click(page.elementLocator(row).getByText(`Thread ${id}`).first(), {
    button: "right",
  });
}

async function openLeadApp(
  threads = ["plain", "lead"],
  options: {
    readonly path?: string;
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
  } = {},
) {
  const environment = installFakeEnvironment(
    threads.map((name) => threadWithHistory(name, 1)),
    {
      acceptCommands: true,
      ...(options.holdCommand === undefined ? {} : { holdCommand: options.holdCommand }),
    },
  );
  await page.viewport(1400, 900);
  const app = await openApp(`/${ENVIRONMENT_ID}/${options.path ?? "plain"}`);
  return {
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      // These outlive the app: left behind by a failure, they would cover or fill the next test's.
      closeLeadQuickAdd();
      useComposerDraftStore.getState().clearComposerContent(QUICK_ADD_DRAFT);
      const move = appAtomRegistry.get(threadHandoffDialog.atom);
      if (move !== null) threadHandoffDialog.close(move);
      environment[Symbol.dispose]();
    },
  };
}

const putsPlainUnderLead = expect.objectContaining({
  type: "thread.tag.set",
  threadId: "plain",
  tagged: true,
  leadParent: expect.objectContaining({ threadId: "lead" }),
});

it("puts the open thread under a lead from the menu behind its title", async () => {
  server.leadThreads = true;
  await using _app = await openLeadApp();
  await page.getByRole("button", { name: "Thread actions for Thread plain" }).click();
  await expect.element(menuItem("Make this a lead thread")).toBeVisible();
  await expect.element(menuItem("Take out of its lead")).not.toBeInTheDocument();
  await menuItem("Put under a lead").click();
  await menuItem("Thread lead").click();
  await vi.waitFor(() => expect(dispatchedCommands()).toContainEqual(putsPlainUnderLead));
});

it("offers the same on the clicked sidebar row, with mouse and keyboard", async () => {
  server.leadThreads = true;
  await using _app = await openLeadApp();

  await openRowMenu("plain");
  await menuItem("Organize").hover();
  await menuItem("Put under a lead").hover();
  await expect.element(menuItem("Thread lead")).toBeVisible();
  // Escape goes back one level at a time.
  await userEvent.keyboard("{ArrowRight}{Escape}");
  await expect.element(menuItem("Thread lead")).not.toBeInTheDocument();
  await expect.element(menuItem("Put under a lead")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}{Enter}");
  await vi.waitFor(() => expect(dispatchedCommands()).toContainEqual(putsPlainUnderLead));

  // The open thread is not a lead; the clicked one is, and has no lead to go under.
  await openRowMenu("lead");
  await menuItem("Organize").hover();
  await expect.element(menuItem("Stop leading: make this a normal thread")).toBeVisible();
  await expect.element(menuItem("Put under a lead")).not.toBeInTheDocument();
  await expect.element(menuItem("Check-ins")).toBeVisible();
  await menuItem("Start fresh when it gets long").click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.tag.set",
        threadId: "lead",
        tag: "fork:fresh-start",
        tagged: true,
      }),
    ),
  );
});

const freshStartTags = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "thread.tag.set" && command.tag === "fork:fresh-start" ? [command.tagged] : [],
  );

it("switches the fresh start on and off again from the menu behind the title", async () => {
  server.leadThreads = true;
  await using _app = await openLeadApp(["plain", "lead"], { path: "lead" });
  const title = page.getByRole("button", { name: "Thread actions for Thread lead" });
  await title.click();
  await menuItem("Start fresh when it gets long").click();
  // The server's own change never arrives here, so the menu may not wait for it.
  await title.click();
  await expect.element(menuItem("Start fresh when it gets long")).not.toBeInTheDocument();
  await menuItem("Stop starting fresh when it gets long").click();
  await title.click();
  await expect.element(menuItem("Start fresh when it gets long")).toBeVisible();
  expect(freshStartTags()).toEqual([true, false]);
});

it("shows a slow switch as saving, and puts it back when it fails", async () => {
  server.leadThreads = true;
  await using _app = await openLeadApp(["plain", "lead"], {
    path: "lead",
    holdCommand: (command) => command.type === "thread.tag.set",
  });
  const title = page.getByRole("button", { name: "Thread actions for Thread lead" });
  await title.click();
  await menuItem("Start fresh when it gets long").click();
  await title.click();
  await expect.element(menuItem("Stop starting fresh when it gets long (saving…)")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await rejectPendingCommand("The server said no");
  await expect.element(page.getByText("Could not update the lead thread")).toBeVisible();
  await title.click();
  await expect.element(menuItem("Start fresh when it gets long")).toBeVisible();
});

it("offers nothing on a server with lead threads off", async () => {
  server.leadThreads = false;
  await using _app = await openLeadApp();
  await page.getByRole("button", { name: "Thread actions for Thread plain" }).click();
  await expect.element(menuItem("Rename thread")).toBeVisible();
  await expect.element(menuItem("Make this a lead thread")).not.toBeInTheDocument();
  await expect.element(menuItem("Put under a lead")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard(QUICK_ADD_KEYS);
  await expect.element(quickAddText()).not.toBeInTheDocument();
  await expect.element(page.getByTestId("lead-quick-add")).not.toBeInTheDocument();
});

const QUICK_ADD_KEYS = "{Control>}{Alt>}k{/Alt}{/Control}";
const quickAddText = () => page.getByRole("textbox", { name: "Message to the lead" });
const quickAddSend = () =>
  page.getByRole("dialog", { name: "Quick add" }).getByRole("button", { name: "Send" });
const leadPicker = () => page.getByRole("combobox", { name: "Lead" });

it("adds a thought to the only lead from another thread, and keeps it when closed by accident", async () => {
  server.leadThreads = true;
  resetWebThreadOutboxForTest(createMemoryWebOutboxStorage());
  await using _app = await openLeadApp();
  await expect.element(page.getByTestId("lead-quick-add")).toBeVisible();
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard(QUICK_ADD_KEYS);
  await expect.element(quickAddText()).toHaveFocus();
  // With one lead there is nothing to pick.
  await expect.element(leadPicker()).not.toBeInTheDocument();
  await expect.element(quickAddSend()).toBeDisabled();
  await userEvent.keyboard("Try a darker header");
  await userEvent.keyboard("{Escape}");
  await expect.element(quickAddText()).not.toBeInTheDocument();
  await expect.element(composer).toHaveFocus();

  await page.getByTestId("lead-quick-add").click();
  await expect.element(quickAddText()).toHaveValue("Try a darker header");
  // The box takes the focus a frame after it shows; until then Enter is the button's.
  await expect.element(quickAddText()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(quickAddText()).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "lead",
        text: "Try a darker header",
      }),
    ),
  );
  // Still where the user was, and the box starts empty.
  await expect
    .element(page.getByRole("button", { name: "Thread actions for Thread plain" }))
    .toBeVisible();
  await page.getByTestId("lead-quick-add").click();
  await expect.element(quickAddText()).toHaveValue("");
  await userEvent.keyboard("{Escape}");
});

it("adds a pasted screenshot to the lead that was picked, and starts there next time", async () => {
  server.leadThreads = true;
  resetWebThreadOutboxForTest(createMemoryWebOutboxStorage());
  await using _app = await openLeadApp(["plain", "lead", "lead-two"]);
  await page.getByTestId("lead-quick-add").click();
  await expect.element(leadPicker()).toBeVisible();
  const other = leadPicker().element().textContent?.includes("lead-two") ? "lead" : "lead-two";
  await leadPicker().click();
  await page.getByRole("option", { name: `Thread ${other}`, exact: true }).click();

  const canvas = new OffscreenCanvas(8, 8);
  canvas.getContext("2d")!.fillRect(0, 0, 8, 8);
  const screenshot = await canvas.convertToBlob({ type: "image/png" });
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([screenshot], "screenshot.png", { type: "image/png" }));
  quickAddText()
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "screenshot.png" })).toBeVisible();

  const waiting: Array<WebQueuedThreadMessage> = [];
  const stop = appAtomRegistry.subscribe(webOutboxByThreadKeyAtom, (threads) =>
    waiting.push(...Object.values(threads).flat()),
  );
  await quickAddSend().click();
  await expect.element(quickAddText()).not.toBeInTheDocument();
  stop();
  // The outbox holds the picture's bytes, so it can wait for the server.
  expect(waiting[0]).toMatchObject({
    threadId: other,
    attachments: [{ name: "screenshot.png", type: "image", blobKey: expect.any(String) }],
  });

  await page.getByTestId("lead-quick-add").click();
  await expect.element(leadPicker()).toHaveTextContent(`Thread ${other}`);
  await expect.element(page.getByRole("img", { name: "screenshot.png" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
});

it("shows and sends only the user's own queued messages in a lead", async () => {
  server.leadThreads = true;
  const lead = threadWithHistory("lead", 1);
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const queued = [
    { name: "report", text: "Report from a child", createdBy: "agent" as const },
    { name: "mine", text: "My own question", createdBy: "user" as const },
  ];
  server.messages = queued.map(({ name, text, createdBy }) => ({
    id: MessageId.make(name),
    threadId: lead.id,
    runId: RunId.make(`run-${name}`),
    nodeId: null,
    role: "user",
    text,
    attachments: [],
    streaming: false,
    createdBy,
    creationSource: "web",
    createdAt: at,
    updatedAt: at,
  }));
  using _environment = installFakeEnvironment(
    [
      {
        ...lead,
        runs: [
          ...lead.runs,
          ...queued.map(({ name }, index) => ({
            ...lead.runs[0]!,
            id: RunId.make(`run-${name}`),
            ordinal: index + 2,
            userMessageId: MessageId.make(name),
            status: "queued" as const,
            startedAt: null,
            completedAt: null,
          })),
        ],
      },
    ],
    { acceptCommands: true },
  );
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/lead`);
  await expect.element(page.getByText("My own question")).toBeVisible();
  await expect.element(page.getByText("Report from a child")).not.toBeInTheDocument();

  // The report is first in the queue, so an unfiltered shortcut would send it instead.
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(expect.objectContaining({ runId: "run-mine" })),
  );
  expect(dispatchedCommands()).not.toContainEqual(expect.objectContaining({ runId: "run-report" }));

  const ref = { environmentId: ENVIRONMENT_ID, threadId: lead.id };
  appAtomRegistry.set(leadThreads.workShownAtom(ref), true);
  await expect.element(page.getByText("Report from a child")).toBeVisible();
});

it("offers to move a lead while it works, from its row and its title, but no single thread", async () => {
  server.leadThreads = true;
  server.isWorking = true;
  using _working = { [Symbol.dispose]: () => void (server.isWorking = false) };
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({ options: [] }),
  );
  using _jobs = answerRpc(FAMILY_MOVE_WS_METHODS.subscribe, () => Stream.make([]));
  await using _app = await openLeadApp(["plain", "lead-two"], { path: "lead-two" });
  const move = menuItem("Continue on another machine…");
  const dialog = page.getByRole("dialog", { name: "Continue on another machine" });

  await page.getByRole("button", { name: /^Working\s*2$/ }).click();
  await openRowMenu("plain");
  await expect.element(move).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");

  await openRowMenu("lead-two");
  await expect.element(menuItem("Archive")).toHaveAttribute("aria-disabled", "true");
  await move.click();
  // Only the dialog of a family has this.
  await expect.element(dialog.getByText("Just this lead")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Thread actions for Thread lead-two" }).click();
  await move.click();
  await expect.element(dialog.getByText("Just this lead")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("keeps the way to a family's progress while the thread leaves, in its row and its title", async () => {
  server.leadThreads = true;
  server.handoff = {
    state: "departing",
    handoffId: "handoff",
    environmentId: EnvironmentId.make("workshop"),
    label: "Workshop",
    family: "move",
  };
  using _moving = { [Symbol.dispose]: () => void (server.handoff = undefined) };
  await using _app = await openLeadApp(["plain", "lead-two"], { path: "lead-two" });
  const move = menuItem("Continue on another machine…");

  await openRowMenu("lead-two");
  await expect.element(move).toBeVisible();
  await userEvent.keyboard("{Escape}");

  await page.getByRole("button", { name: "Thread actions for Thread lead-two" }).click();
  await expect.element(move).toBeVisible();
  await userEvent.keyboard("{Escape}");
});

it("moves a family nowhere by itself when the machine its agent named is not linked", async () => {
  server.leadThreads = true;
  const [lead, child] = [threadWithHistory("lead", 1), threadWithHistory("plain", 1)];
  const { messageId: _message, ...item } = lead.items[1] as Extract<
    (typeof lead.items)[number],
    { readonly type: "assistant_message" }
  >;
  using _environment = installFakeEnvironment([
    {
      ...lead,
      items: [
        ...lead.items,
        {
          ...item,
          id: TurnItemId.make("ask"),
          ordinal: 2,
          type: "handoff_request",
          environmentId: EnvironmentId.make("gone"),
          label: "Old laptop",
          handoffStatus: "pending",
        },
      ],
    },
    {
      ...child,
      delegatedFrom: { environmentId: ENVIRONMENT_ID, threadId: lead.id, title: lead.title },
    },
  ]);
  const linked = { environmentId: EnvironmentId.make("mini"), label: "Mac mini" };
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({ options: [{ ...linked, projectId: null, reason: null }] }),
  );
  using _jobs = answerRpc(FAMILY_MOVE_WS_METHODS.subscribe, () => Stream.make([]));
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/lead`);

  await page.getByRole("button", { name: "Move with its threads…" }).click();
  const dialog = page.getByRole("dialog", { name: "Continue on another machine" });
  await expect.element(dialog.getByText(/is not linked\. Choose another one\./)).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: /^Move/ })).toBeDisabled();
  // Nothing to say yet about what moves where.
  await expect.element(dialog.getByRole("list")).not.toBeInTheDocument();
  await expect.element(dialog.getByText(/^0 of/)).not.toBeInTheDocument();
});
