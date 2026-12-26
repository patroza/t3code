import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { answerLeadNotify, type LeadNotice, type LeadNotifyScreen } from "./leadNotify.ts";

const lead = {
  environmentId: EnvironmentId.make("m02"),
  threadId: ThreadId.make("lead"),
  title: "Checkout",
};
const notice: LeadNotice = { type: "show", id: "note", lead, leadCount: 1 };
const makeScreen = (over: Partial<LeadNotifyScreen> = {}) => ({
  idleMs: () => 1_200.4,
  isLookingAt: () => false,
  show: vi.fn(async () => true),
  close: vi.fn(),
  ...over,
});

it("says how long ago it was used without showing anything", async () => {
  const screen = makeScreen();
  expect(await answerLeadNotify(screen, { type: "ask", id: "ask" })).toEqual({
    id: "ask",
    idleMs: 1_200,
    shown: false,
  });
  expect(screen.show).not.toHaveBeenCalled();
});

it("shows it, unless the user has that lead in front of them", async () => {
  const away = makeScreen();
  expect(await answerLeadNotify(away, notice)).toMatchObject({ shown: true });
  expect(away.show).toHaveBeenCalledWith(notice);
  const there = makeScreen({ isLookingAt: ({ threadId }) => threadId === lead.threadId });
  expect(await answerLeadNotify(there, notice)).toMatchObject({ shown: true });
  expect(there.show).not.toHaveBeenCalled();
});

it("leaves it to the phone when the system does not show it", async () => {
  for (const show of [async () => false, () => Promise.reject(new Error("blocked"))]) {
    expect(await answerLeadNotify(makeScreen({ show }), notice)).toMatchObject({ shown: false });
  }
});

it("takes it down when it is over", async () => {
  const screen = makeScreen();
  expect(await answerLeadNotify(screen, { type: "close", id: "note" })).toBeNull();
  expect(screen.close).toHaveBeenCalledWith("note");
});
