/** Fork: one-tap project filters for the pinned projects, above the thread list. */
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadRequest } from "./threadStatus.ts";

interface ShortcutGroup {
  readonly key: string;
  readonly title: string;
  readonly projects: ReadonlyArray<{ readonly pinnedAt?: string | null | undefined }>;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
}

export type ProjectShortcut<Group extends ShortcutGroup> = Group & {
  readonly active: boolean;
  /** A thread in it waits for the user. */
  readonly needsYou: boolean;
};

const projectKey = (ref: ScopedProjectRef) => `${ref.environmentId}:${ref.projectId}`;

const pinnedSince = (group: ShortcutGroup) =>
  group.projects.reduce<string | null>(
    (first, { pinnedAt }) =>
      pinnedAt != null && (first === null || pinnedAt < first) ? pinnedAt : first,
    null,
  );

/** "owner/repo" as "repo": the owner says little and would name most icons' initials. */
const shortTitle = (title: string) => title.slice(title.lastIndexOf("/") + 1) || title;

/** Short titles for projects shown together: two that would read the same keep their owners. */
export function shortProjectTitles(titles: ReadonlyArray<string>): ReadonlyArray<string> {
  const short = titles.map(shortTitle);
  return short.map((title, at) =>
    short.indexOf(title) === short.lastIndexOf(title) ? title : titles[at]!,
  );
}

/** The pinned projects in the order they were pinned, so a button never moves on its own. */
export function projectShortcuts<Group extends ShortcutGroup>(input: {
  readonly groups: ReadonlyArray<Group>;
  readonly activeKeys: ReadonlyArray<string>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Leads whose threads ask something, by thread key. */
  readonly askingLeads: ReadonlySet<string>;
}): ReadonlyArray<ProjectShortcut<Group>> {
  const pinned = input.groups.flatMap((group) => {
    const since = pinnedSince(group);
    return since === null ? [] : [{ group, since }];
  });
  if (pinned.length === 0) return [];
  const asking = new Set<string>();
  for (const thread of input.threads) {
    if (thread.archivedAt !== null) continue;
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    if (resolveThreadRequest(thread) !== null || input.askingLeads.has(key)) {
      asking.add(projectKey(thread));
    }
  }
  pinned.sort((left, right) => left.since.localeCompare(right.since));
  const titles = shortProjectTitles(pinned.map(({ group }) => group.title));
  return pinned.map(({ group }, at) => ({
    ...group,
    title: titles[at]!,
    active: input.activeKeys.includes(group.key),
    needsYou: group.projectRefs.some((ref) => asking.has(projectKey(ref))),
  }));
}
