// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { RegistryContext } from "@effect/atom-react";
import {
  act,
  type ComponentType,
  type ReactNode,
  type Ref,
  useImperativeHandle,
  useLayoutEffect,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  viewAtom: null as unknown,
  families: new Set<string>(),
  lists: 0,
  lays: true,
  toTop: vi.fn(),
}));

type BoxProps = { children?: ReactNode };
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children, onLayout }: BoxProps & { onLayout?: () => void }) => {
    useLayoutEffect(() => (state.lays ? onLayout?.() : undefined), []);
    return <div>{children}</div>;
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: (props: {
    data: ReadonlyArray<{ key: string }>;
    renderItem: ComponentType<{ item: unknown }>;
    contentInsetAdjustmentBehavior?: string;
    ListHeaderComponent?: ReactNode;
    ref?: Ref<unknown>;
  }) => {
    useState(() => state.lists++);
    useImperativeHandle(props.ref, () => ({ scrollToOffset: state.toTop }));
    return (
      <section data-inset={props.contentInsetAdjustmentBehavior}>
        {props.ListHeaderComponent}
        {props.data.map((item) => (
          <props.renderItem key={item.key} item={item} />
        ))}
      </section>
    );
  },
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string; tintColorClassName?: string; className?: string }) => (
    <i>{[props.name, props.tintColorClassName, props.className].filter(Boolean).join(" ")}</i>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: BoxProps) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../../components/ui/Progress", () => ({ Progress: () => null }));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({ children }: BoxProps) => <div>{children}</div>,
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../native/glass-header-options", () => ({ GLASS_HEADER_OPTIONS: {} }));
vi.mock("../settings/components/SettingsSection", () => ({ SettingsSection: () => null }));
vi.mock("./useHandoffProject", () => ({ useHandoffProject: () => ({}) }));
vi.mock("../../state/presentation", () => ({
  threadListEnvironmentsAtom: Atom.make({ machineByEnvironmentId: new Map() }),
}));
vi.mock("../../state/leadThreads", () => ({
  leadThreads: {
    isLeadAtom: ({ threadId }: { threadId: string }) => Atom.make(() => threadId === "lead"),
  },
}));
vi.mock("../../state/familyMove", () => ({
  familyMoves: {
    open: () => ({ viewAtom: state.viewAtom, remember: () => {} }),
    hasFamilyAtom: (key: string) => Atom.make(() => state.families.has(key)),
  },
}));

const { familyKey } = await import("@t3tools/client-runtime/state/family-move");
const { sheetRoute } = await import("../layout/route-options");
const { FamilyMoveSheet } = await import("./FamilyMoveSheet");
const { threadHandoffRoute } = await import("./threadHandoffRoute");

const ref = (id: string) => ({
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make(id),
});
const row = (tone: string, check: unknown = null) => ({
  key: tone,
  environmentId: ref("a").environmentId,
  depth: 0,
  title: tone,
  isLead: false,
  machine: "Laptop",
  to: "Workshop",
  status: null,
  tone,
  label: () => tone,
  lines: [],
  check,
  canRetry: false,
});
const text = () => "text";
async function render(view: object) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.viewAtom = Atom.make({ error: null, ...view });
  const element = document.createElement("div");
  const root = createRoot(element);
  await act(async () => root.render(<FamilyMoveSheet threadRef={ref("a")} onClose={() => {}} />));
  const html = element.innerHTML;
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  return { html, icons: [...html.matchAll(/<i>(.*?)<\/i>/g)].map(([, icon]) => icon) };
}

it("gives each mark its own colour, and keeps the top of the list below the sheet's bar", async () => {
  const { html, icons } = await render({
    kind: "progress",
    title: text,
    alert: null,
    moved: 1,
    total: 4,
    count: text,
    sentence: null,
    footnote: null,
    start: null,
    stop: null,
    cut: null,
    confirm: null,
    again: null,
    rows: ["done", "active", "warning", "error"].map((tone) => row(tone)),
  });
  expect(icons).toEqual([
    "checkmark.circle accent-adaptive-emerald-600-400",
    "clock accent-primary-text",
    "clock accent-warning-foreground",
    "exclamationmark.triangle accent-danger-foreground",
  ]);
  expect(html).toContain('data-inset="automatic"');
});

const progress = {
  kind: "progress",
  title: text,
  alert: null,
  moved: 1,
  total: 4,
  count: text,
  sentence: null,
  footnote: null,
  start: null,
  stop: null,
  cut: null,
  confirm: null,
  again: null,
  error: null,
  rows: [row("done")],
};

it("keeps Android's list through every page, as the sheet cannot be dragged without it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const viewAtom = Atom.make<object>({ kind: "loading" });
  Object.assign(state, { lists: 0, viewAtom });
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <FamilyMoveSheet keepsList threadRef={ref("a")} onClose={() => {}} />
      </RegistryContext.Provider>,
    ),
  );
  const confirm = { title: text, text, keep: text, cut: text };
  for (const view of [progress, { ...progress, confirm }, progress]) {
    state.toTop.mockClear();
    await act(async () => registry.set(viewAtom, view));
    expect(state.toTop).toHaveBeenCalledOnce();
  }
  expect(state.lists).toBe(1);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("shows no row until the choices above it have their height", async () => {
  state.lays = false;
  expect((await render(progress)).icons).toEqual([]);
  state.lays = true;
  expect((await render(progress)).icons).toHaveLength(1);
});

it("asks in place of the list before it ends running turns", async () => {
  const { html } = await render({
    kind: "progress",
    rows: [row("done")],
    confirm: { title: () => "Stop 2?", text: () => "Lost.", keep: text, cut: () => "Stop them" },
  });
  expect(html).toContain("Lost.");
  expect(html).toContain("Stop them");
  expect(html).not.toContain("checkmark.circle");
});

it("draws a box that cannot be ticked paler than one that can", async () => {
  const { icons } = await render({
    kind: "choose",
    destinations: [],
    destination: null,
    choices: [],
    projects: [],
    changed: null,
    notes: [],
    action: { label: text, enabled: true },
    starting: false,
    rows: [
      row("plain", { checked: true, disabled: false }),
      row("muted", { checked: false, disabled: false }),
      row("error", { checked: false, disabled: true }),
    ],
  });
  expect(icons).toEqual([
    "checkmark.circle.fill accent-primary-text",
    "circle accent-foreground-muted",
    "circle accent-foreground-muted opacity-40",
  ]);
});

it("opens at full height for a family, and for a lead whose threads are not loaded, only", () => {
  state.families.add(familyKey(ref("parent")));
  const plain = sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 });
  expect(threadHandoffRoute(ref("single"))).toEqual(plain);
  for (const id of ["parent", "lead"])
    expect(threadHandoffRoute(ref(id))).toEqual({ ...plain, sheetInitialDetentIndex: "last" });
});
