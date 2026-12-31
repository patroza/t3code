// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process tree for /proc.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { assert, describe, it } from "@effect/vitest";

import { stopZygotesBeforeExit } from "./DesktopExitChildren.ts";

const isRunning = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !"ZX".includes(stat.charAt(stat.lastIndexOf(")") + 2));
  } catch {
    return false;
  }
};

describe.runIf(NodeFS.existsSync("/proc/self/task"))("stopChildProcessesBeforeExit", () => {
  it("kills zygote children before returning and leaves other helpers running", async () => {
    const spawnTitled = async (title: string) => {
      const echo = ["-e", "process.stdin.pipe(process.stdout)"];
      const child = NodeChildProcess.spawn(process.execPath, echo, { argv0: title, stdio: "pipe" });
      // "spawn" can fire before Linux shows the new command line; an echo proves it runs.
      child.stdin.write("ready");
      await new Promise((resolve) => child.stdout.once("data", resolve));
      return child;
    };
    // Chromium rewrites a zygote's argv into one space-separated title.
    const zygote = await spawnTitled("/opt/T3 Code/t3code --type=zygote --no-sandbox");
    const utility = await spawnTitled("/opt/T3 Code/t3code --type=utility");
    try {
      stopZygotesBeforeExit(process.pid);

      assert.isFalse(isRunning(zygote.pid!));
      assert.isTrue(isRunning(utility.pid!));
    } finally {
      zygote.kill("SIGKILL");
      utility.kill("SIGKILL");
    }
  });
});
