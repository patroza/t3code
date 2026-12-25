// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced atoms need a live server connection; this test guards the fork surfaces against upstream merges
import type { LeadChild } from "@t3tools/client-runtime/state/lead-threads";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  send: vi.fn(),
  childrenAtom: null as unknown,
  workShownAtom: null as unknown,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.send }));
vi.mock("../../state/leadThreads", async (original) => ({
  ...(await original<typeof import("../../state/leadThreads")>()),
  useIsLeadThread: () => true,
  leadThreads: { childrenAtom: () => state.childrenAtom, workShownAtom: () => state.workShownAtom },
}));
vi.mock("./useLeadThreadActions", () => ({
  useLeadProjectRef: () => ({ environmentId: "env", projectId: "project" }),
  useLeadThreadsEnabled: () => true,
  useLeadThreadActions: () => ({ createLead: state.send }),
}));

import { SidebarProvider } from "../ui/sidebar";
import { createSearchHighlight } from "../sidebar/SidebarSearchResults";
import { SidebarThreadHeader } from "../sidebar/SidebarThreadHeader";
import { LeadThreadDetails } from "./LeadThreadPanel";
import { LeadThreadQuestions } from "./LeadThreadQuestions";

const environmentId = EnvironmentId.make("env");
const lead = { environmentId, threadId: ThreadId.make("lead") };

const asking = (id: string, title: string, question: string): LeadChild => ({
  thread: { environmentId, threadId: ThreadId.make(id) },
  title,
  state: "needs-you",
  mark: "needs-you",
  reason: null,
  receded: false,
  machine: null,
  readOnly: false,
  linked: false,
  question: {
    requestId: RuntimeRequestId.make(`request-${id}`),
    createdAt: "2026-12-24T00:00:00.000Z",
    responseCapability: "live",
    dismissible: false,
    questions: [
      {
        id: "q",
        header: "Choice",
        question,
        multiSelect: false,
        options: [
          { label: "$50", description: "" },
          { label: "$75", description: "" },
        ],
      },
    ],
  },
});

it("lists a lead's threads and sends an answer to the thread that asked", async () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.childrenAtom = Atom.make<ReadonlyArray<LeadChild>>([
    asking("tone", "Rewrite checkout messages", "Which tone?"),
    asking("shipping", "Add free shipping", "Which subtotal?"),
    {
      ...asking("coupon", "Fix the coupon", ""),
      state: "open",
      mark: "done",
      reason: () => "PR #3414 in review",
      question: null,
    },
    {
      ...asking("docs", "Update the docs", ""),
      state: "ready",
      mark: "ready",
      question: null,
    },
  ]);
  state.workShownAtom = Atom.make(false);
  const onOpenThread = vi.fn();
  await using screen = await render(
    <>
      <LeadThreadDetails threadRef={lead}>Branch and workspace</LeadThreadDetails>
      <LeadThreadQuestions threadRef={lead} onOpenThread={onOpenThread} />
    </>,
  );
  await expect.element(screen.getByRole("heading", { name: "4 threads" })).toBeInTheDocument();
  await expect.element(screen.getByRole("list", { name: "Ready to merge" })).toBeInTheDocument();
  await expect.element(screen.getByText("PR #3414 in review")).toBeInTheDocument();
  await expect.element(screen.getByText("Branch and workspace")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Next question" }).click();
  await screen.getByLabelText("Answer for Add free shipping").fill("$60");
  await screen.getByRole("button", { name: "Answer", exact: true }).click();
  await vi.waitFor(() =>
    expect(state.send).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: "shipping", requestId: "request-shipping", answers: { q: "$60" } },
    }),
  );
});

it("offers a new lead thread in the sidebar header", async () => {
  await using screen = await render(
    <SidebarProvider>
      <SidebarThreadHeader
        hasProjects
        newThreadDisabled={false}
        newThreadInProjectShortcutLabel={null}
        newThreadShortcutLabel={null}
        onNewThread={() => {}}
        projectScope={null}
        showNewThreadInProjectHint={false}
        searchInputRef={createRef()}
        isSearching={false}
        searchHighlight={createSearchHighlight()}
        onSearchFocus={() => {}}
        searchQuery=""
        searchResultKeys={[]}
        onClearSearch={() => {}}
        onSearchKeyDown={() => {}}
        onSearchQueryChange={() => {}}
      />
    </SidebarProvider>,
  );
  await expect.element(screen.getByTestId("new-lead-thread")).toBeInTheDocument();
});
