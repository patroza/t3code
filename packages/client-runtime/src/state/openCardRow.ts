/**
 * Fork: a card that waits shows its question in the conversation too, at the point where it was
 * asked. No message can be told for certain to belong to a card, so this row is where its heading
 * leads. The answer brings the question along, so the row is gone once there is one.
 */
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { isUserCardId } from "@t3tools/shared/userCards";

type Row = OrchestrationV2ProjectedTurnItem;
type Question = Pick<
  Extract<Row["item"], { type: "user_input_request" }>,
  "type" | "status" | "requestId" | "questions"
>;

/** An open card's question. Null for any other item. */
export const openCardText = (
  item: Question | { readonly type: Exclude<Row["item"]["type"], Question["type"]> },
): string | null =>
  item.type === "user_input_request" && item.status === "waiting" && isUserCardId(item.requestId)
    ? item.questions.map(({ question }) => question).join("\n\n")
    : null;

// The timelines reuse what they derived from a row while it is the same object.
const shownRows = new WeakMap<Row, Row>();

/** Every timeline's hook: open cards as messages the agent sent, which each client draws and finds. */
export function withOpenCards(rows: ReadonlyArray<Row>): ReadonlyArray<Row> {
  if (!rows.some(({ item }) => openCardText(item) !== null)) return rows;
  return rows.map((row) => {
    const { item } = row;
    const text = openCardText(item);
    if (text === null) return row;
    const known = shownRows.get(row);
    if (known !== undefined) return known;
    const shown: Row = {
      ...row,
      item: {
        id: item.id,
        threadId: item.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        providerThreadId: item.providerThreadId ?? null,
        providerTurnId: item.providerTurnId ?? null,
        nativeItemRef: item.nativeItemRef,
        parentItemId: item.parentItemId,
        ordinal: item.ordinal,
        title: item.title,
        startedAt: item.startedAt,
        completedAt: item.startedAt,
        updatedAt: item.updatedAt,
        status: "completed",
        type: "dynamic_tool",
        toolName: "mcp__t3-code__send_to_user",
        input: null,
        output: { structuredContent: { sentMessage: text } },
      },
    };
    shownRows.set(row, shown);
    return shown;
  });
}

/** The share of the view left above the row a jump lands on: a card needs what led to it in view. */
export const roomAbove = (rowId: string | null, usual: number): number =>
  rowId !== null && isUserCardId(rowId.replace("turn-item:", "")) ? 0.6 : usual;
