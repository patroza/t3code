import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { answerLeadNotify, type LeadNotice, type LeadNotifyScreen } from "./leadNotify.ts";

const m02 = EnvironmentId.make("m02");
const lead = {
  environmentId: m02,
  threadId: ThreadId.make("lead"),
  title: "Checkout",
};
const notice: LeadNotice = { type: "show", id: "note", lead, leadCount: 1 };
const makeScreen = (over: Partial<LeadNotifyScreen> = {}) => ({
  idleMs: () => 1_200.4,
  appIdleMs: () => 60_000.4,
  isLookingAt: () => false,
  show: vi.fn(async () => true),
  close: vi.fn(),
  showing: () => [],
  seen: vi.fn(),
  ...over,
});

it("says how long ago it was used without showing anything", async () => {
  const screen = makeScreen({ idleMs: async () => 1_200.4 });
  expect(await answerLeadNotify(screen, { type: "ask", id: "ask" }, m02)).toEqual({
    id: "ask",
    idleMs: 1_200,
    appIdleMs: 60_000,
    shown: false,
  });
  expect(screen.show).not.toHaveBeenCalled();
});

it("shows it, unless the user has that lead in front of them", async () => {
  const away = makeScreen();
  expect(await answerLeadNotify(away, notice, m02)).toMatchObject({ shown: true });
  expect(away.show).toHaveBeenCalledWith(notice, m02);
  const there = makeScreen({ isLookingAt: ({ threadId }) => threadId === lead.threadId });
  expect(await answerLeadNotify(there, notice, m02)).toMatchObject({ shown: true });
  expect(there.show).not.toHaveBeenCalled();
  // It may correct one on the screen, and must not come up again later.
  expect(there.close).toHaveBeenCalledWith("note");
  expect(there.seen).toHaveBeenCalledWith("note", m02);
});

it("leaves it to the phone when the system does not show it", async () => {
  for (const show of [async () => false, () => Promise.reject(new Error("blocked"))]) {
    expect(await answerLeadNotify(makeScreen({ show }), notice, m02)).toMatchObject({
      shown: false,
    });
  }
});

it("takes it down when it is over", async () => {
  const screen = makeScreen();
  expect(await answerLeadNotify(screen, { type: "close", id: "note" }, m02)).toBeNull();
  expect(screen.close).toHaveBeenCalledWith("note");
});
