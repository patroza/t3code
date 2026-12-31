import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { HtmlRenderDocument } from "./BrowserDocumentFrame";

it("keeps the selection toolbar closed when Escape comes before a queued selection report", async () => {
  // The selection script has queued its report when this later listener presses Escape.
  const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><span>Revenue</span><script>
      addEventListener("message", ({ data }) => {
        if (data !== "escape-before-report") return;
        document.addEventListener("selectionchange", () => {
          dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage("reported", "*")));
        }, { once: true });
        const selection = getSelection();
        const range = selection.getRangeAt(0);
        selection.removeAllRanges();
        selection.addRange(range);
      });
    </script></body></html>`);
  const reported = vi.fn();
  const listener = new AbortController();
  using _listener = { [Symbol.dispose]: () => listener.abort() };
  window.addEventListener("message", ({ data }) => data === "reported" && reported(), {
    signal: listener.signal,
  });
  const src = URL.createObjectURL(
    new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
  );
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  await using screen = await render(
    <HtmlRenderDocument src={src} title="Chart" onCite={() => true} />,
  );
  const frame = screen.getByTitle("Chart");
  const revenue = page.frameLocator(frame).getByText("Revenue");
  const cite = screen.getByRole("button", { name: "Cite selection in composer" });
  await revenue.dblClick();
  await expect.element(cite).toBeVisible();

  (frame.element() as HTMLIFrameElement).contentWindow?.postMessage("escape-before-report", "*");
  await vi.waitFor(() => expect(reported).toHaveBeenCalled());
  await expect.element(cite).not.toBeInTheDocument();

  // Selecting the same word again is a new selection, so its toolbar opens.
  await revenue.dblClick();
  await expect.element(cite).toBeVisible();
});
