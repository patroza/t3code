// oxlint-disable t3code/no-mock-soup-in-tests -- only the desktop shell and a connected server are replaced, without which the switch does not show
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { computerIdleMs, followInput } from "../../state/appUseFork";
import "../../index.css";
import { render } from "../../../test/render";
import { LeadNotifySettings } from "./LeadNotifySettings";

vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isElectron: true,
}));
// No server is connected here, and the row waits for one that sends.
vi.mock("../../state/leadNotifyFork", async (importOriginal) => {
  const [actual, Atom] = await Promise.all([
    importOriginal<typeof import("../../state/leadNotifyFork")>(),
    import("effect/reactivity/Atom"),
  ]);
  const sendersAtom = Atom.make([EnvironmentId.make("here")]);
  return { ...actual, leadNotify: { ...actual.leadNotify, sendersAtom } };
});

it("with the switch on, only T3 itself makes a shared computer count as used", async () => {
  // Someone plays on it without a pause.
  let systemIdleMs = 0;
  window.desktopBridge = {
    getSystemIdleMs: async () => systemIdleMs,
    getLocalEnvironmentBootstraps: () => [],
  } as unknown as DesktopBridge;
  using stack = new DisposableStack();
  stack.defer(() => Reflect.deleteProperty(window, "desktopBridge"));
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <LeadNotifySettings />
    </AppAtomRegistryProvider>,
  );
  const onlyT3 = page.getByRole("switch", { name: "Only count this computer while I use T3 Code" });
  await expect.element(onlyT3).not.toBeChecked();
  expect(await computerIdleMs()).toBe(0);

  await userEvent.click(onlyT3);
  await expect.element(onlyT3).toBeChecked();
  expect(await computerIdleMs()).toBeGreaterThan(3 * 60_000);
  followInput(window);
  await userEvent.keyboard("a");
  expect(await computerIdleMs()).toBeLessThan(60_000);
  // Locked right after that, it says so with a long time.
  systemIdleMs = 86_400_000;
  expect(await computerIdleMs()).toBe(86_400_000);

  systemIdleMs = 0;
  await userEvent.click(onlyT3);
  expect(await computerIdleMs()).toBe(0);

  await userEvent.click(page.getByRole("switch", { name: "Notify me when a lead needs me" }));
  await expect.element(onlyT3).toBeDisabled();
});
