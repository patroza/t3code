import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { appIdleMs, followInput } from "./appUseFork";

it("counts what the user does although its handler stops it, and nothing the page sends", async () => {
  using stack = new DisposableStack();
  using now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  followInput(window);
  // As the terminal, the composer and some controls do with what they handle.
  const mount = (tag: "textarea" | "button", type: "keydown" | "pointerdown") => {
    const element = document.body.appendChild(document.createElement(tag));
    stack.defer(() => element.remove());
    element.addEventListener(type, (event) => event.stopPropagation());
    return element;
  };
  const input = mount("textarea", "keydown");
  const button = mount("button", "pointerdown");
  button.textContent = "Open";

  // The built-in browser does this for each press in it, an agent's too.
  button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  expect(appIdleMs()).toBe(1_000_000);

  input.focus();
  await userEvent.keyboard("a");
  expect(appIdleMs()).toBe(0);
  now.mockReturnValue(2_000_000);
  expect(appIdleMs()).toBe(1_000_000);
  await userEvent.keyboard("{Enter}");
  expect(appIdleMs()).toBe(0);
  now.mockReturnValue(3_000_000);
  await userEvent.click(button);
  expect(appIdleMs()).toBe(0);
});
