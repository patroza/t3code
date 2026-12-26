// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork surface against upstream merges
import type { MenuAction } from "@react-native-menu/menu";
import type { LeadThreadActions } from "@t3tools/client-runtime/state/lead-threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

type Shown = {
  actions: ReadonlyArray<MenuAction>;
  onPressAction: (event: { nativeEvent: { event: string } }) => void;
};
const state = vi.hoisted(() => ({
  shown: null as unknown,
  putUnderLead: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
}));

vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: unknown) => {
    state.shown = props;
    return null;
  },
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "id" }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../state/leadThreads", () => ({
  leadThreads: {
    actionsAtom: () =>
      Atom.make<LeadThreadActions>({
        toggle: "make",
        leads: [{ ref: lead, title: "Checkout" }],
        canTakeOut: true,
        startsFresh: null,
        savesStartsFresh: false,
        checkIns: [],
      }),
    putUnderLead: state.putUnderLead,
  },
}));
import { LeadRowMenu } from "./LeadRowMenu";

const environmentId = EnvironmentId.make("here");
const lead: ScopedThreadRef = { environmentId, threadId: ThreadId.make("lead") };
const pressed = { environmentId, id: ThreadId.make("pressed") };
const rowActions: MenuAction[] = [
  { id: "settle", title: "Settle" },
  { id: "more", title: "More", subactions: [{ id: "copy-thread", title: "Copy thread" }] },
];
const onPressAction = vi.fn();

function openMenu(canOperate: boolean) {
  renderToStaticMarkup(
    <LeadRowMenu
      thread={pressed}
      canOperate={canOperate}
      actions={rowActions}
      onPressAction={onPressAction}
    >
      {null}
    </LeadRowMenu>,
  );
  return state.shown as Shown;
}

beforeEach(() => vi.clearAllMocks());

it("adds the lead actions to a row's menu and runs them on the pressed thread", () => {
  const { actions, onPressAction: press } = openMenu(true);
  const more = actions.find(({ id }) => id === "more")?.subactions ?? [];
  expect(more.map(({ title }) => title)).toEqual([
    "Make this a lead thread",
    "Put under a lead",
    "Take out of its lead",
    "Copy thread",
  ]);

  press({ nativeEvent: { event: more[1]!.subactions![0]!.id! } });
  expect(state.putUnderLead).toHaveBeenCalledWith(
    expect.anything(),
    { environmentId, threadId: pressed.id },
    expect.objectContaining({ ref: lead }),
    expect.any(Function),
  );
  expect(onPressAction).not.toHaveBeenCalled();

  press({ nativeEvent: { event: "settle" } });
  expect(onPressAction).toHaveBeenCalledOnce();
});

it("leaves the menu alone for someone who may not change the thread", () => {
  expect(openMenu(false).actions).toEqual(rowActions);
});
