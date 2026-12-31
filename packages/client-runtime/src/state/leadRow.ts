/** Fork: how a lead's row in a thread list differs from the rows beside it. */
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import type { SidebarRowItemId, SidebarRowLayout, SidebarRowToken } from "../threadRowLayout.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  buildProjectGroups,
  memberIconFallbacks,
  projectDisplayNamesByKey,
  type ProjectGroupingSettings,
  sameProjects,
} from "./projectGrouping.ts";
import { shortProjectTitles } from "./projectShortcuts.ts";

export {
  createOverviewAtom,
  isOverviewEmpty,
  type Overview,
  OVERVIEW_GROUP_SIZE,
  OVERVIEW_GROUPS,
  OVERVIEW_MACHINES_LABEL,
  overviewDetails,
  type OverviewMachine,
  type OverviewRow,
} from "./overview.ts";

/** The row items a lead draws itself, by layout key. */
export const LEAD_PROJECTS_KEY = "lead-projects";
export const LEAD_STATUS_KEY = "lead-status";

const LINES = ["top", "middle", "bottom"] as const;
const leadLayouts = new WeakMap<SidebarRowLayout, SidebarRowLayout>();

/**
 * The row layout the user set, for a lead: its projects' icons take the place of the project, and
 * what its threads do starts the last line in place of the machine, which says little about
 * threads on several.
 */
export function leadRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  const known = leadLayouts.get(layout);
  if (known !== undefined) return known;
  const shows = (id: SidebarRowItemId) =>
    LINES.some((line) => layout[line].some((token) => token.id === id));
  const projectItem = shows("projectIcon") ? "projectIcon" : "projectName";
  const dropped: SidebarRowToken[] = [];
  const lineFor = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.flatMap((token): ReadonlyArray<SidebarRowToken> => {
      if (token.id === projectItem) {
        return [{ id: "projectIcon", form: null, key: LEAD_PROJECTS_KEY }];
      }
      if (token.id !== "projectName" && token.id !== "environment") return [token];
      dropped.push(token);
      return [];
    });
  const lines = {
    top: lineFor(layout.top),
    middle: lineFor(layout.middle),
    bottom: lineFor(layout.bottom),
  };
  const statusLine = layout.bottom.some((token) => token.id === "title") ? "middle" : "bottom";
  const next: SidebarRowLayout = {
    ...lines,
    [statusLine]: [{ id: "environment", form: "wide", key: LEAD_STATUS_KEY }, ...lines[statusLine]],
    hidden: [
      ...layout.hidden.filter((token) => token.id !== "projectIcon" || !shows(projectItem)),
      ...dropped,
    ],
    keepLines: layout.keepLines,
  };
  leadLayouts.set(layout, next);
  return next;
}

export interface LeadProject {
  /** Of the project's group, so one repository on two machines has one. */
  readonly key: string;
  readonly title: Msg | string;
  readonly project: EnvironmentProject;
  /** Projects whose icon to show, in order, when this one has none. */
  readonly iconFallbacks: ReadonlyArray<EnvironmentProject>;
}

interface IndexedProject extends LeadProject {
  readonly title: string;
  /** What stands for the whole group: a lead's other projects show it, not a thread's checkout. */
  readonly group: LeadProject & { readonly title: string };
}

export type LeadProjectIndex = ReadonlyMap<string, IndexedProject>;

const NO_PROJECT = msg("No project");

const refKey = (ref: ScopedProjectRef) => `${ref.environmentId}:${ref.projectId}`;

/** Every project as a lead's row shows it, grouped like the rest of the app. */
export function indexLeadProjects(
  input: Omit<Parameters<typeof buildProjectGroups<EnvironmentProject>>[0], "settings"> & {
    readonly settings: ProjectGroupingSettings;
  },
): LeadProjectIndex {
  const groups = buildProjectGroups({ ...input, groupScratchProjects: true });
  const names = projectDisplayNamesByKey(input.projects, groups);
  const projects = new Map(
    input.projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const index = new Map<string, IndexedProject>();
  for (const { key, label, representative, members, memberProjectRefs } of groups) {
    const checkouts = members.map((member) => member.project);
    const present = (project: EnvironmentProject, title: string) => ({
      key,
      title,
      project,
      iconFallbacks: memberIconFallbacks(checkouts, representative, project),
    });
    const group = present(representative, label);
    for (const ref of memberProjectRefs) {
      const project = projects.get(refKey(ref));
      if (project === undefined) continue;
      index.set(refKey(ref), { ...present(project, names.get(refKey(ref)) ?? label), group });
    }
  }
  return index;
}

/**
 * The lead's own project, then the others by name, each once. By name rather than by thread, so
 * they keep their order while threads start and finish.
 */
function leadProjects(
  refs: ReadonlyArray<ScopedProjectRef>,
  index: LeadProjectIndex,
): ReadonlyArray<LeadProject> {
  const [own, ...others] = refs.map((ref) => index.get(refKey(ref)));
  const groups = new Map(
    others.flatMap((project) => (project === undefined ? [] : [[project.key, project.group]])),
  );
  if (own !== undefined) groups.delete(own.key);
  const shown = [
    ...(own === undefined ? [] : [own]),
    ...[...groups.values()].sort(
      (left, right) => left.title.localeCompare(right.title) || left.key.localeCompare(right.key),
    ),
  ];
  const titles = shortProjectTitles(shown.map(({ title }) => title));
  return shown.map(({ key, project, iconFallbacks }, at) => ({
    key,
    title: project.isScratch ? NO_PROJECT : titles[at]!,
    project,
    iconFallbacks,
  }));
}

const NO_PROJECTS: ReadonlyArray<LeadProject> = [];

/** The projects of a lead's row. It only changes when what the row draws does. */
export const createLeadProjectsAtom = (
  /** The lead's own project and those of its open threads. Empty for any other thread. */
  projectRefsAtom: Atom.Atom<ReadonlyArray<ScopedProjectRef>>,
  indexAtom: Atom.Atom<LeadProjectIndex>,
): Atom.Atom<ReadonlyArray<LeadProject>> =>
  Atom.make((get): ReadonlyArray<LeadProject> => {
    const refs = get(projectRefsAtom);
    return refs.length === 0 ? NO_PROJECTS : leadProjects(refs, get(indexAtom));
  }).pipe(
    Atom.withEquality<ReadonlyArray<LeadProject>>(
      (left, right) =>
        left.length === right.length &&
        left.every((project, at) => {
          const other = right[at]!;
          return (
            project.key === other.key &&
            project.title === other.title &&
            project.project === other.project &&
            sameProjects(project.iconFallbacks, other.iconFallbacks)
          );
        }),
    ),
  );
