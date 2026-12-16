// oxlint-disable effecttsgo/node-builtin-import -- reads the upstream module to keep the fork hook in place
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { minimapAudioSyncDefaultFor } from "./minimapAudioSyncFork";

const LINUX =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code Chrome/144.0.0.0 Electron/44.12.2 Safari/537.36";
const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) T3Code Chrome/144.0.0.0 Electron/44.12.2 Safari/537.36";
const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code Chrome/144.0.0.0 Electron/44.12.2 Safari/537.36";

describe("minimap system audio default", () => {
  it("starts off on Linux, where the request only opens the screen-share portal", () => {
    expect(minimapAudioSyncDefaultFor(true, LINUX)).toBe(false);
  });

  it("starts on in the macOS and Windows desktop apps, and off in browsers", () => {
    expect(minimapAudioSyncDefaultFor(true, MAC)).toBe(true);
    expect(minimapAudioSyncDefaultFor(true, WINDOWS)).toBe(true);
    expect(minimapAudioSyncDefaultFor(false, MAC)).toBe(false);
  });

  it("is the default minimapAudioSync.ts reads", () => {
    const source = NodeFS.readFileSync(new URL("./minimapAudioSync.ts", import.meta.url), "utf8");
    expect(source).toContain("useLocalStorage(key, minimapAudioSyncDefault, Schema.Boolean)");
  });
});
