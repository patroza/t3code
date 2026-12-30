/**
 * Fork: three linked servers with an invented family, to try moving it by hand. No real thread or
 * model. `node scripts/scenarios/family-move-trial.ts [address]`; phones have to reach the address.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { run, ScenarioError } from "./shell.ts";
import { prepareHome, SCENARIO_MACHINE_ENV, start } from "./start-app.ts";

const WEB_PORT = 5871;
const NAMES = ["Laptop", "Mac mini", "Workshop"] as const;
type Name = (typeof NAMES)[number];

const Started = Schema.fromJsonString(Schema.Struct({ threadId: ThreadId }));
const Paired = Schema.fromJsonString(Schema.Struct({ credential: Schema.String }));
const Ticket = Schema.Struct({ ticket: Schema.String });
const Described = Schema.Struct({ environmentId: EnvironmentId });
const decodeStarted = Schema.decodeEffect(Started);
const decodePaired = Schema.decodeEffect(Paired);
const failed = (message: string) => new ScenarioError({ message });

const makeMachine = Effect.fn("trial.machine")(function* (input: {
  readonly name: Name;
  readonly root: string;
  readonly address: string;
  readonly webOrigin: string;
  readonly port: number;
}) {
  const { name, root, address, webOrigin, port } = input;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const checkout = yield* HostProcess.WorkingDirectory;
  const host = yield* HostProcess.Environment;
  const home = path.join(root, name.replaceAll(" ", "-"));
  yield* prepareHome(home);
  const env = {
    PATH: `${path.join(home, "bin")}:${host.PATH ?? ""}`,
    HOME: root,
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    ...SCENARIO_MACHINE_ENV,
    T3CODE_ENVIRONMENT_LABEL: name,
    T3CODE_ENVIRONMENT_MACHINE_KIND: name === "Laptop" ? "laptop" : "desktop",
  };
  const origin = `http://${address}:${port}`;
  const cli = (args: ReadonlyArray<string>) =>
    run(node, ["apps/server/src/bin.ts", ...args, "--base-dir", home], { cwd: checkout, env });

  let life: Scope.Closeable | undefined;
  const turnOn = Effect.gen(function* () {
    if (life !== undefined) return;
    life = yield* Scope.make();
    const ready = yield* Deferred.make<void>();
    yield* start({
      cwd: checkout,
      command: node,
      args: [
        "apps/server/src/bin.ts",
        "serve",
        "--host",
        address === "127.0.0.1" ? address : "0.0.0.0",
        "--port",
        String(port),
        "--base-dir",
        home,
        "--dev-url",
        webOrigin,
      ],
      env,
      onLine: (line) =>
        line.startsWith("Token:") ? Effect.asVoid(Deferred.succeed(ready, undefined)) : Effect.void,
    }).pipe(Scope.provide(life));
    yield* Deferred.await(ready).pipe(
      Effect.timeout("60 seconds"),
      Effect.mapError(() => failed(`${name} did not start.`)),
    );
  });
  const turnOff = Effect.gen(function* () {
    if (life === undefined) return;
    yield* Scope.close(life, Exit.void);
    life = undefined;
  });
  yield* Effect.addFinalizer(() => turnOff);

  /** A connection for one request, as the server may have been off since the last one. */
  const openRpc = Effect.gen(function* () {
    const token = (yield* cli(["auth", "session", "issue", "--token-only"])).stdout.trim();
    const { ticket } = yield* HttpClient.execute(
      HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(token),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Ticket)));
    const socket = `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`;
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Socket.layerWebSocket(socket)),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(NodeWS.layerWebSocketConstructor),
      ),
    );
    return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  });

  return { name, home, origin, cli, turnOn, turnOff, openRpc };
});
type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const git = (cwd: string, ...args: ReadonlyArray<string>) => run("git", args, { cwd });

const pairingToken = Effect.fn("trial.pairingToken")(function* (machine: Machine) {
  const { stdout } = yield* machine.cli(["auth", "pairing", "create", "--json"]);
  return (yield* decodePaired(stdout)).credential;
});
const linkTo = Effect.fn("trial.link")(function* (from: Machine, to: Machine) {
  const pairingCode = yield* pairingToken(to);
  const rpc = yield* from.openRpc;
  yield* rpc["peerLinks.link"]({ url: to.origin, pairingCode, access: "full-access" });
}, Effect.scoped);

let commands = 0;
const newThread = Effect.fn("trial.thread")(function* (input: {
  readonly on: Machine;
  readonly folder: string;
  readonly title: string;
  readonly isLead?: boolean;
  /** The lead it is put under. */
  readonly under?: { readonly on: Machine; readonly id: ThreadId; readonly title: string };
  /** `bench-stream` works for a quarter of an hour, or until it is stopped. */
  readonly model?: "multi-turn" | "bench-stream";
}) {
  const { on, folder, title, isLead = false, under, model = "multi-turn" } = input;
  const { stdout } = yield* on
    .cli([
      "thread",
      "start",
      folder,
      `Work on: ${title}`,
      "--title",
      title,
      "--provider",
      "devReplay",
      "--model",
      model,
      ...(model === "bench-stream" ? [] : ["--wait"]),
      "--json",
    ])
    .pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 20 }));
  const { threadId } = yield* decodeStarted(stdout);
  const tag = Effect.fnUntraced(function* (
    name: string,
    leadParent?: { environmentId: EnvironmentId; threadId: ThreadId; title: string },
  ) {
    const rpc = yield* on.openRpc;
    yield* rpc["orchestration.dispatchCommand"]({
      type: "thread.tag.set",
      commandId: CommandId.make(`command:trial:${(commands += 1)}:${threadId}`),
      threadId,
      tag: name,
      tagged: true,
      ...(leadParent === undefined ? {} : { leadParent }),
    });
  }, Effect.scoped);
  if (isLead) yield* tag(LEAD_THREAD_TAG);
  if (under !== undefined) {
    const { environmentId } = yield* HttpClient.get(
      `${under.on.origin}/.well-known/t3/environment`,
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Described)));
    yield* tag(ledByTag(under.id), {
      environmentId,
      threadId: under.id,
      title: under.title,
    });
  }
  return { on, id: threadId, title };
});

const STEPS = `
WHAT TO PRESS, AND WHAT SHOULD BE SEEN
(web: right-click a thread. Phone: long-press it. Or the menu of the open thread, or the palette.)

 1. On "Release 4.2" choose "Continue on another machine", then "Workshop".
    Four choices. "Also its threads on Laptop" is on, with 5 threads. The list shows 8 threads on
    three levels. 5 go from Laptop to Workshop, 3 stay on Mac mini. The button says 5 threads.
 2. Press each other choice. "Just this lead": 1. "All its threads, everywhere": 7 of 8, and
    "Signing setup" says that its folder is not a Git repository.
    "Choose threads": boxes appear, and the one of "Signing setup" cannot be pressed.
 3. Leave the dialog open and type  new  here. "Refunds" appears in the list, marked as new, and a
    line says that the threads changed. The number on the button counts it.
 4. Choose "Also its threads on Laptop" and move. The dialog turns into the progress: threads go one
    after the other, leads last. "Payment form" is at work, so its leads keep working until it ends.
    The line above says who is waited for. The stop button names how many stay on Laptop.
 5. Close the dialog, reload the page or close the app. Open the same menu again: the progress is
    still there. Open "Payment form" under "Checkout rewrite": its notice says that new messages
    move with it, and "Show the move" leads back. Send it a message: it waits.
 6. Type  off workshop . Within a minute the dialog says that Workshop is not answering, and what
    waits keeps working on Laptop. Type  on workshop , then stop the turn of "Payment form": the
    move goes on by itself, and everything ends on Workshop. No finished thread starts to work.
 7. Open "Release 4.2" on Workshop. It leads the same threads, "iOS build" on Mac mini too. The
    message from step 5 is in "Payment form", once, and still on hold, as its turn was stopped.
    The thread list shows the leads only, and no copy that stayed on Laptop.
 8. Type  again  for a fresh family. Open the dialog as in step 1, then type  break  to spoil the
    folder of "Receipt emails", and move. Only that one fails, with a reason and "Try again". Type
    repair  and press it: it moves. (Broken before the dialog opens, it is left out with a reason.)
 9. Press the stop button while "Payment form" is still waited for. What has moved stays on
    Workshop. The rest stays on Laptop and works on. The dialog says that it stopped until you close
    it or press "Choose again", which still has Workshop selected.
10. Move "Changelog and docs" alone, and "Checkout rewrite" from its own menu. The first opens the
    old dialog for one thread, the second the new one with its two threads.
11. Look at it in dark mode, at phone width, with large text, and once with a screen reader: each row
    says its title, from where to where, and its notes.

COMMANDS   new | off <machine> | on <machine> | break | repair | again | quit
`;

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const node = yield* HostProcess.ExecutablePath;
  const checkout = yield* HostProcess.WorkingDirectory;
  const host = yield* HostProcess.Environment;
  const [address = "127.0.0.1"] = yield* (yield* Stdio.Stdio).args;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-family-move-trial-" });
  const webOrigin = `http://${address}:${WEB_PORT}`;

  const machines = yield* Effect.forEach(NAMES, (name) =>
    Effect.flatMap(net.reserveLoopbackPort(), (port) =>
      makeMachine({ name, root, address, webOrigin, port }),
    ),
  );
  const [laptop, mini, workshop] = machines as [Machine, Machine, Machine];
  yield* Console.log("Starting three servers…");
  yield* Effect.forEach(machines, ({ turnOn }) => turnOn, { concurrency: 3 });

  // One repository, cloned on each machine, and on the Mac mini also a folder without Git.
  const seed = path.join(root, "seed");
  yield* git(root, "init", "--quiet", "--initial-branch=main", seed);
  yield* fs.writeFileString(path.join(seed, "README.md"), "An invented shop.\n");
  yield* git(seed, "add", "--all");
  yield* git(
    seed,
    "-c",
    "user.name=Trial",
    "-c",
    "user.email=trial@example.invalid",
    "commit",
    "--quiet",
    "--message=start",
  );
  const repoOf = (machine: Machine) => path.join(machine.home, "shop");
  for (const machine of machines) {
    yield* git(root, "clone", "--quiet", seed, repoOf(machine));
    yield* git(
      repoOf(machine),
      "remote",
      "set-url",
      "origin",
      "https://example.invalid/team/shop.git",
    );
    yield* machine.cli(["project", "add", repoOf(machine), "--title", "shop"]);
  }
  const plain = path.join(mini.home, "signing");
  yield* fs.makeDirectory(plain);
  yield* mini.cli(["project", "add", plain, "--title", "signing"]);
  yield* Console.log("Linking them…");
  for (const [from, to] of [
    [laptop, workshop],
    [mini, workshop],
    [laptop, mini],
    [workshop, laptop],
    [workshop, mini],
  ] as const)
    yield* linkTo(from, to);

  let checkoutLead: Effect.Success<ReturnType<typeof newThread>> | undefined;
  let receipts: string | undefined;
  const plant = Effect.gen(function* () {
    yield* Console.log("Planting the family…");
    const on = laptop;
    const folder = repoOf(laptop);
    const release = yield* newThread({ on, folder, title: "Release 4.2", isLead: true });
    const rewrite = yield* newThread({
      on,
      folder,
      title: "Checkout rewrite",
      isLead: true,
      under: release,
    });
    checkoutLead = rewrite;
    yield* newThread({ on, folder, title: "Payment form", under: rewrite, model: "bench-stream" });
    // A checkout of its own, which `break` can spoil without touching the others.
    receipts = path.join(laptop.home, `receipts-${(commands += 1)}`);
    yield* git(root, "clone", "--quiet", seed, receipts);
    yield* git(receipts, "remote", "set-url", "origin", "https://example.invalid/team/shop.git");
    yield* laptop.cli(["project", "add", receipts, "--title", "shop receipts"]);
    yield* newThread({ on, folder: receipts, title: "Receipt emails", under: rewrite });
    yield* newThread({ on, folder, title: "Changelog and docs", under: release });
    const ios = yield* newThread({
      on: mini,
      folder: repoOf(mini),
      title: "iOS build",
      isLead: true,
      under: release,
    });
    yield* newThread({ on: mini, folder: plain, title: "Signing setup", under: ios });
    yield* newThread({ on: mini, folder: repoOf(mini), title: "TestFlight upload", under: ios });
  });
  yield* plant;

  yield* Console.log("Starting the web app…");
  const laptopPort = new URL(laptop.origin).port;
  yield* start({
    cwd: checkout,
    command: node,
    args: [
      "scripts/dev-runner.ts",
      "dev:web",
      "--home-dir",
      laptop.home,
      "--no-seed",
      "--port",
      laptopPort,
      "--dev-url",
      webOrigin,
      "--",
      "--host",
      address,
    ],
    env: { ...host, ...SCENARIO_MACHINE_ENV, T3CODE_PORT_OFFSET: String(WEB_PORT - 5733) },
    onLine: () => Effect.void,
  });
  yield* net.hasListenerOnHost(WEB_PORT, address).pipe(
    Effect.filterOrFail(
      (listening) => listening,
      () => failed(`The web app does not listen on ${webOrigin}.`),
    ),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 90 }),
  );

  const connect = Effect.gen(function* () {
    yield* Console.log("\nCONNECT (each code works once; type `codes` for new ones)");
    yield* Console.log(`  Web app: ${webOrigin}/pair#token=${yield* pairingToken(laptop)}`);
    yield* Console.log("  Then Settings > Connections > Add environment, for both of these:");
    for (const machine of [mini, workshop])
      yield* Console.log(
        `    ${machine.name}: ${machine.origin}  code ${yield* pairingToken(machine)}`,
      );
    if (address !== "127.0.0.1") {
      yield* Console.log("  Phone: add these three the same way:");
      for (const machine of machines)
        yield* Console.log(
          `    ${machine.name}: ${machine.origin}  code ${yield* pairingToken(machine)}`,
        );
    }
  });
  yield* connect;
  yield* Console.log(STEPS);

  const machineOf = (name: string) =>
    machines.find((machine) => machine.name.toLowerCase().startsWith(name.toLowerCase()));
  const spoiled = () => `${receipts}/.git-spoiled`;
  const command = Effect.fn("trial.command")(function* (line: string) {
    const [word = "", ...rest] = line.trim().split(/\s+/);
    const machine = machineOf(rest.join(" ") || "?");
    switch (word) {
      case "":
        return;
      case "codes":
        return yield* connect;
      case "new":
        yield* newThread({
          on: laptop,
          folder: repoOf(laptop),
          title: "Refunds",
          ...(checkoutLead === undefined ? {} : { under: checkoutLead }),
        });
        return yield* Console.log('Added "Refunds" under "Checkout rewrite".');
      case "off":
      case "on":
        if (machine === undefined) return yield* Console.log("Which machine?");
        yield* word === "off" ? machine.turnOff : machine.turnOn;
        return yield* Console.log(`${machine.name} is ${word}.`);
      case "break":
        yield* fs.rename(`${receipts}/.git`, spoiled());
        return yield* Console.log('The folder of "Receipt emails" is no Git repository now.');
      case "repair":
        yield* fs.rename(spoiled(), `${receipts}/.git`);
        return yield* Console.log('The folder of "Receipt emails" is fine again.');
      case "again":
        yield* plant;
        return yield* Console.log("A fresh family is on Laptop and Mac mini.");
      default:
        return yield* Console.log(
          "new | off <machine> | on <machine> | break | repair | again | codes | quit",
        );
    }
  });
  yield* (yield* Stdio.Stdio).stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.takeWhile((line) => line.trim() !== "quit"),
    Stream.runForEach((line) =>
      command(line).pipe(Effect.catchCause((cause) => Console.error("That failed.", cause))),
    ),
  );
  yield* Console.log("Stopping, and removing the trial's folders…");
});

main.pipe(
  Effect.scoped,
  Effect.provide([NodeServices.layer, NetService.layer, FetchHttpClient.layer]),
  NodeRuntime.runMain,
);
