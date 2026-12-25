// oxlint-disable t3code/no-mock-soup-in-tests -- the fake socket is the only replaced layer; this test guards the fork entries against upstream merges
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";

const server = vi.hoisted(() => ({ leadThreads: true }));

// The fake socket, on a server with lead threads where "lead" leads.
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
    const withFlag = <T extends object>(config: T) => ({
      ...config,
      featureFlags: { leadThreads: server.leadThreads },
    });
    const withFlagEvent = (event: ServerConfigStreamEvent) =>
      event.type === "snapshot" ? { ...event, config: withFlag(event.config) } : event;
    const withTags = (item: OrchestrationV2ShellStreamItem) =>
      item.kind === "snapshot"
        ? {
            ...item,
            snapshot: {
              ...item.snapshot,
              threads: item.snapshot.threads.map((thread) =>
                thread.id === "lead" ? { ...thread, tags: [LEAD_THREAD_TAG] } : thread,
              ),
            },
          }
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

async function openLeadApp() {
  const environment = installFakeEnvironment(
    ["plain", "lead"].map((name) => threadWithHistory(name, 1)),
    { acceptCommands: true },
  );
  await page.viewport(1400, 900);
  const app = await openApp(`/${ENVIRONMENT_ID}/plain`);
  return {
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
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

it("offers nothing on a server with lead threads off", async () => {
  server.leadThreads = false;
  await using _app = await openLeadApp();
  await page.getByRole("button", { name: "Thread actions for Thread plain" }).click();
  await expect.element(menuItem("Rename thread")).toBeVisible();
  await expect.element(menuItem("Make this a lead thread")).not.toBeInTheDocument();
  await expect.element(menuItem("Put under a lead")).not.toBeInTheDocument();
});
