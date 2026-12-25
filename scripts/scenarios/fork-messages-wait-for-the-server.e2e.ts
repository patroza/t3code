/// <reference lib="dom" />
// Fork only: goes with the fork's message outbox once pingdotgg/t3code#59089 or its successor lands.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- pauses and kills the server it spawned
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeSqlite from "node:sqlite";

import { expect } from "e2e";

import { APP_DIR } from "../e2e.config.ts";
import { SECOND_HOME } from "./second-server.ts";
import { prepareHome, SCENARIO_MACHINE_ENV } from "./start-app.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./t3.ts";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        address === null || typeof address === "string"
          ? reject(new Error("No free port."))
          : resolve(address.port),
      );
    });
  });

/** A server that can be frozen and restarted on the same port and data. */
function restartableServer(port: number, devUrl: string) {
  let child: NodeChildProcess.ChildProcess | null = null;
  return {
    start: () =>
      new Promise<string>((resolve, reject) => {
        const started = NodeChildProcess.spawn(
          process.execPath,
          ["apps/server/src/bin.ts", "serve", "--host", "127.0.0.1", "--port", String(port)].concat(
            ["--base-dir", SECOND_HOME, "--dev-url", devUrl],
          ),
          {
            cwd: APP_DIR,
            env: {
              PATH: `${SECOND_HOME}/bin:${process.env.PATH ?? ""}`,
              HOME: process.env.HOME,
              T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
              ...SCENARIO_MACHINE_ENV,
            },
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        child = started;
        let output = "";
        started.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const token = /^Token:\s*(\S+)/m.exec(output)?.[1];
          if (token !== undefined) resolve(token);
        });
        started.once("exit", (code) => reject(new Error(`The server exited with ${code}.`)));
      }),
    freeze: () => child?.kill("SIGSTOP"),
    thaw: () => child?.kill("SIGCONT"),
    kill: () =>
      new Promise<void>((resolve) => {
        const running = child;
        child = null;
        if (running === null || running.exitCode !== null || running.signalCode !== null) {
          resolve();
          return;
        }
        running.once("exit", () => resolve());
        running.kill("SIGKILL");
      }),
  };
}

const storedUserMessages = (threadId: string) => {
  const database = new NodeSqlite.DatabaseSync(`${SECOND_HOME}/userdata/statev2.sqlite`, {
    readOnly: true,
  });
  try {
    return database
      .prepare(
        `SELECT json_extract(payload_json, '$.text') AS text
         FROM orchestration_v2_projection_messages
         WHERE thread_id = ? AND json_extract(payload_json, '$.role') = 'user'
         ORDER BY rowid`,
      )
      .all(threadId)
      .map((row) => String(row.text));
  } finally {
    database.close();
  }
};

test(
  "Messages wait for a stopped server and arrive once, in order",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("local-demo");
    const port = await freePort();
    const host = `http://127.0.0.1:${port}`;
    await runPromise(prepareHome(SECOND_HOME));
    const server = restartableServer(port, app.baseUrl ?? "");
    const second = makeState(SECOND_HOME);
    const waiting = browser.locator('[data-testid="thread-outbox"] li');
    const composer = browser
      .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
      .first();
    const send = async (text: string) => {
      await composer.fill(text);
      await browser.keyboard.press("Enter");
    };
    try {
      const token = await server.start();
      const project = await second.state.project("remote-demo");
      const { threadId } = await second.state.thread({
        project,
        title: "Waits",
        messages: ["Start"],
      });
      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("dialog", { name: "Backend added" }).waitFor();
      const path = `/${await runPromise(environmentId(host))}/${threadId}`;
      await app.open(path);
      await screen.getByText("Start", { exact: true }).first().waitFor();

      // Stopped: every message is accepted, and a reload keeps them.
      await server.kill();
      await screen
        .getByText(/^Scenario is (reconnecting|offline)$/)
        .first()
        .waitFor();
      for (const text of ["wait one", "wait two", "wait three", "unwanted"]) await send(text);
      await expect(waiting).toHaveCount(4);
      await app.screenshot("messages-waiting");
      await screen.getByRole("button", "Delete waiting message").nth(3).tap();
      await expect(waiting).toHaveCount(3);
      await browser.reload();
      await expect(waiting).toHaveCount(3);
      await screen.getByRole("button", "Edit waiting message").nth(1).tap();
      await screen.getByRole("textbox", "Edit waiting message").fill("wait two, edited");
      await screen.getByRole("button", "Save", { exact: true }).tap();
      await screen.getByText("wait two, edited").waitFor();
      // Opened without its server, the app does not know yet what it may do there.
      await send("wait four");
      await expect(waiting).toHaveCount(4);
      await app.screenshot("messages-waiting-after-reload");

      // A second window on the same thread, with its own memory and the shared storage.
      await browser.evaluate((source) => {
        const frame = document.createElement("iframe");
        frame.id = "second-window";
        frame.src = source;
        frame.style.cssText =
          "position:fixed;right:0;bottom:0;width:480px;height:320px;opacity:.01";
        frame.style.pointerEvents = "none";
        document.body.append(frame);
        return null;
      }, path);
      await browser
        .frameLocator("#second-window")
        .getByText("wait four", { exact: true })
        .first()
        .waitFor();
      await server.start();
      await expect(waiting).toHaveCount(0, { timeout: 60_000 });
      const afterRestart = ["Start", "wait one", "wait two, edited", "wait three", "wait four"];
      expect(storedUserMessages(threadId)).toEqual(afterRestart);
      await app.screenshot("messages-arrived");

      // Too slow to answer: the second message is accepted while the first is still on its way.
      server.freeze();
      await send("slow one");
      await send("slow two");
      await expect(waiting).toHaveCount(2);
      await app.screenshot("second-message-while-first-is-sending");
      // The server then gets the first one twice: from the old connection and from the queue.
      await browser.reload();
      await expect(waiting).toHaveCount(2);
      server.thaw();
      await expect(waiting).toHaveCount(0, { timeout: 60_000 });
      const afterSlow = [...afterRestart, "slow one", "slow two"];
      expect(storedUserMessages(threadId)).toEqual(afterSlow);

      // Killed while a normal send is on its way.
      server.freeze();
      await send("lost one");
      await send("lost two");
      await server.kill();
      await expect(waiting).toHaveCount(2, { timeout: 60_000 });
      await app.screenshot("lost-send-is-waiting");
      await server.start();
      await expect(waiting).toHaveCount(0, { timeout: 60_000 });
      expect(storedUserMessages(threadId)).toEqual([...afterSlow, "lost one", "lost two"]);
    } finally {
      server.thaw();
      await server.kill();
    }
  },
);
