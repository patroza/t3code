import { describe, expect, it } from "vite-plus/test";
import { IssueTrackerKind } from "@t3tools/contracts/issue";

import { issueAssigneesAfterPicks, issueAssigneeSelection } from "./issueSelection.ts";

describe("Multica single-assignee selection", () => {
  const patrick = {
    id: "user-patrick",
    login: "patrick@acme.test",
    name: "Patrick",
    avatarUrl: null,
  };
  const alex = { id: "user-alex", login: "alex@acme.test", name: "Alex", avatarUrl: null };

  it("replaces an existing assignee instead of sending both old and new assignees", () => {
    const detail = {
      tracker: IssueTrackerKind.make("multica"),
      assignees: [{ login: "patrick@acme.test", name: "Patrick", avatarUrl: null }],
    };
    const selection = issueAssigneeSelection(detail, new Map());
    expect(selection.selected(patrick)).toBe(true);
    expect(selection.selected(alex)).toBe(false);

    const draft = selection.toggle(alex);
    expect(issueAssigneesAfterPicks(detail, draft)).toEqual(["user-alex"]);
  });
});
