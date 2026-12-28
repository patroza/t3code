import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LeadPushSetInput } from "@t3tools/contracts/leadThreadRpc";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  answerAddresses,
  clearHandledNotices,
  leadPushBehind,
  type LeadPushServer,
  type LeadPushSetting,
  type PresentedNotice,
  startLeadPush,
} from "./leadPush.ts";

const server = (id: string, connected = true): LeadPushServer => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  connected,
  sends: true,
});

const makePhone = (servers: ReadonlyArray<LeadPushServer>, stored: string | null = null) => {
  const registry = AtomRegistry.make();
  const settingAtom = Atom.make<LeadPushSetting | null>(null).pipe(Atom.keepAlive);
  const serversAtom = Atom.make(servers).pipe(Atom.keepAlive);
  /** The addresses each server holds. */
  const holds = new Map<string, Set<string>>(servers.map(({ label }) => [label, new Set()]));
  const sent: Array<LeadPushSetInput> = [];
  const disk = { value: stored };
  const answers = { lost: false };
  const push = startLeadPush({
    registry,
    settingAtom,
    serversAtom,
    load: async () => disk.value,
    save: async (value) => void (disk.value = value),
    send: async (environmentId, input) => {
      sent.push(input);
      const held = holds.get(environmentId)!;
      if (input.on) held.add(input.token);
      else held.delete(input.token);
      return !answers.lost;
    },
  });
  return {
    push,
    holds,
    sent,
    disk,
    answers,
    behind: () => leadPushBehind(registry.get(settingAtom)!, registry.get(serversAtom)),
    connect: async (next: ReadonlyArray<LeadPushServer>) => {
      registry.set(serversAtom, next);
      await push.update({});
    },
  };
};

it("sends nothing until the user turns it on, then turns every server off at once", async () => {
  const phone = makePhone([server("m02"), server("smart")]);
  await phone.push.loaded;
  expect(phone.sent).toEqual([]);

  await phone.push.update({ on: true, token: "a" });
  expect([...phone.holds.values()].map((held) => [...held])).toEqual([["a"], ["a"]]);
  expect(phone.behind()).toEqual([]);

  await phone.push.update({ on: false });
  expect([...phone.holds.values()].map((held) => held.size)).toEqual([0, 0]);
  expect(phone.behind()).toEqual([]);
  phone.push.dispose();
});

it("names a server it could not turn off, also after a restart, and catches up", async () => {
  const phone = makePhone([server("m02"), server("smart")]);
  await phone.push.update({ on: true, token: "a" });
  await phone.connect([server("m02"), server("smart", false)]);
  await phone.push.update({ on: false });
  expect(phone.behind()).toEqual(["smart"]);
  phone.push.dispose();

  const restarted = makePhone([server("m02"), server("smart", false)], phone.disk.value);
  await restarted.push.loaded;
  expect(restarted.behind()).toEqual(["smart"]);
  await restarted.connect([server("m02"), server("smart")]);
  expect(restarted.sent).toEqual([{ token: "a", on: false, includeQuestion: false }]);
  expect(restarted.behind()).toEqual([]);
  restarted.push.dispose();
});

it("turns off a server whose answer was lost, and takes back an old address", async () => {
  const phone = makePhone([server("m02")]);
  phone.answers.lost = true;
  await phone.push.update({ on: true, token: "a" });
  expect(phone.behind()).toEqual(["m02"]);
  phone.answers.lost = false;
  await phone.push.update({ token: "b" });
  expect([...phone.holds.get("m02")!]).toEqual(["b"]);
  await phone.push.update({ on: false });
  expect(phone.holds.get("m02")!.size).toBe(0);
  phone.push.dispose();
});

it("tells a server again when it comes back, since it may have forgotten the phone", async () => {
  const phone = makePhone([server("m02")]);
  await phone.push.update({ on: true, token: "a" });
  phone.holds.get("m02")!.clear();
  await phone.connect([server("m02", false)]);
  await phone.connect([server("m02")]);
  expect([...phone.holds.get("m02")!]).toEqual(["a"]);
  phone.push.dispose();
});

it("clears what is over by its server's word, and asks only for what is on the phone", async () => {
  const asked: Array<readonly [string, ReadonlyArray<string>]> = [];
  const dismissed: Array<string> = [];
  const notice = (id: string, environmentId: string) => ({
    identifier: `apple-${id}`,
    data: { deepLink: "/needs-you", leadNotify: { id, environmentId } },
  });
  const clear = (presented: ReadonlyArray<PresentedNotice>) =>
    clearHandledNotices({
      presented: async () => presented,
      dismiss: async (identifier) => void dismissed.push(identifier),
      isConnected: (id) => id !== "offline",
      over: async (id, ids) => {
        asked.push([id, ids]);
        return id === "silent" ? null : ids.filter((one) => one.startsWith("over"));
      },
    });
  await clear([{ identifier: "other", data: { deepLink: "/threads/a/b" } }]);
  expect(asked).toEqual([]);
  await clear([
    notice("over-1", "m02"),
    notice("waits", "m02"),
    notice("over-2", "smart"),
    notice("over-3", "offline"),
    notice("over-4", "silent"),
    { identifier: "other", data: null },
  ]);
  expect(asked).toEqual([
    ["m02", ["over-1", "waits"]],
    ["smart", ["over-2"]],
    ["silent", ["over-4"]],
  ]);
  expect(dismissed.toSorted()).toEqual(["apple-over-1", "apple-over-2"]);
});

it("sends an answer to the address in use first, and to each saved one once", () => {
  const route = (httpBaseUrl: string) => ({
    target: {} as never,
    profile: Option.some({ _tag: "BearerConnectionProfile", httpBaseUrl } as never),
  });
  const entry = {
    profile: route("http://home:3773").profile,
    alternateRoutes: [
      route("https://tunnel.example"),
      { target: {} as never, profile: Option.some({ _tag: "SshConnectionProfile" } as never) },
      { target: {} as never, profile: Option.none() },
    ],
  };
  expect(answerAddresses("https://tunnel.example", entry)).toEqual([
    "https://tunnel.example",
    "http://home:3773",
  ]);
  expect(answerAddresses(null, undefined)).toEqual([]);
});
