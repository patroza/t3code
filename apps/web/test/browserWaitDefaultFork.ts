import { vi } from "vite-plus/test";

const DEFAULT_BROWSER_WAIT_TIMEOUT_MS = 5_000;

const PATCHED = Symbol.for("t3code.fork.browserWaitDefaultPatched");

type WaitOptions = number | { timeout?: number; interval?: number; message?: string };

function withDefaultTimeout(options?: WaitOptions): WaitOptions {
  if (options === undefined) {
    return { timeout: DEFAULT_BROWSER_WAIT_TIMEOUT_MS };
  }
  if (typeof options === "number" || options.timeout !== undefined) {
    return options;
  }
  return { ...options, timeout: DEFAULT_BROWSER_WAIT_TIMEOUT_MS };
}

const vitestUtils = vi as typeof vi & { [PATCHED]?: boolean };

if (!vitestUtils[PATCHED]) {
  const originalWaitFor = vi.waitFor.bind(vi);
  const originalWaitUntil = vi.waitUntil.bind(vi);

  vi.waitFor = ((callback, options) =>
    originalWaitFor(callback, withDefaultTimeout(options))) as typeof vi.waitFor;
  vi.waitUntil = ((callback, options) =>
    originalWaitUntil(callback, withDefaultTimeout(options))) as typeof vi.waitUntil;

  vitestUtils[PATCHED] = true;
}
