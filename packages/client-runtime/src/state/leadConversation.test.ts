import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createLeadConversation } from "./leadConversation.ts";

type Rows = ReadonlyArray<OrchestrationV2ProjectedTurnItem>;

const row = (ordinal: number, shown = false) =>
  ({
    visibility: "local",
    item: { id: `item-${ordinal}`, ordinal, type: shown ? "user_message" : "reasoning" },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

const setup = () => {
  const rowsAtom = Atom.make<Rows>([]).pipe(Atom.keepAlive);
  const answerFamily = Atom.family((_before: string) =>
    Atom.make<AsyncResult.AsyncResult<Rows>>(AsyncResult.initial(true)).pipe(Atom.keepAlive),
  );
  const hidesWorkAtom = Atom.make(true).pipe(Atom.keepAlive);
  const conversation = createLeadConversation({
    hidesWorkAtom: () => hidesWorkAtom,
    rowsAtom: () => rowsAtom,
    leadSinceAtom: () => Atom.make(null),
    answerAtom: ({ beforeItemId }) => answerFamily(beforeItemId),
    shownRows: (rows) => rows.filter(({ item }) => item.type === "user_message"),
  });
  const registry = AtomRegistry.make();
  const earlier = conversation.earlierMessagesAtom("machine\u0000lead");
  return {
    registry,
    rowsAtom,
    answerFamily,
    hidesWorkAtom,
    earlier,
    ordinals: () => registry.get(earlier).map(({ item }) => item.ordinal),
  };
};

it("keeps what the user saw while a newer page loads, also after leaving the lead", () => {
  const lead = setup();
  lead.registry.set(lead.answerFamily("item-10"), AsyncResult.success([row(4, true)]));
  lead.registry.set(lead.rowsAtom, [row(10), row(11, true), row(12)]);
  let close = lead.registry.mount(lead.earlier);
  assert.deepEqual(lead.ordinals(), [4]);

  lead.registry.set(lead.rowsAtom, [row(50), row(51)]);
  assert.deepEqual(lead.ordinals(), [4, 11]);

  close();
  lead.registry.set(lead.rowsAtom, [row(90), row(91)]);
  close = lead.registry.mount(lead.earlier);
  assert.deepEqual(lead.ordinals(), [4, 11]);

  // The server's answer has the last word.
  lead.registry.set(
    lead.answerFamily("item-90"),
    AsyncResult.success([row(11, true), row(60, true)]),
  );
  assert.deepEqual(lead.ordinals(), [11, 60]);
  close();
});

it("uses a saved answer until the server's, without rows the page already holds", () => {
  const lead = setup();
  lead.registry.set(
    lead.answerFamily("item-10"),
    AsyncResult.success([row(4, true), row(12, true)], { waiting: true }),
  );
  lead.registry.set(lead.rowsAtom, [row(10), row(12, true)]);
  const close = lead.registry.mount(lead.earlier);
  assert.deepEqual(lead.ordinals(), [4]);
  lead.registry.set(lead.hidesWorkAtom, false);
  assert.deepEqual(lead.ordinals(), []);
  close();
});
