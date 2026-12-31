import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  LEAD_PROJECTS_KEY,
  LEAD_STATUS_KEY,
  leadRowLayout,
} from "@t3tools/client-runtime/state/lead-row";
import { leadActivityLabel, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { leadProjectsAtom, leadThreads, useIsLeadThread } from "../../state/leadThreads";

export type LeadRowThread = EnvironmentThreadShell;

interface LeadRowContent {
  readonly metrics: { readonly projectIconSize: number; readonly machineIconSize: number };
  readonly tone: { readonly text: string; readonly icon: string };
}

const PROJECT_ICON_SIZE = 20;

const refOf = (thread: LeadRowThread) => scopeThreadRef(thread.environmentId, thread.id);

/** ThreadRowLines' hook: the user's row layout, with a lead's own two items in it. */
export function useLeadRowLayout(
  thread: LeadRowThread | undefined,
  layout: SidebarRowLayout,
): SidebarRowLayout {
  return useIsLeadThread(thread === undefined ? null : refOf(thread))
    ? leadRowLayout(layout)
    : layout;
}

/** ThreadListRow's hook: a row reads as one label, which for a lead names its projects too. */
export function useLeadRowLabel(thread: LeadRowThread, label: string): string {
  const gt = useGT();
  const m = useMessages();
  const projects = useAtomValue(leadProjectsAtom(refOf(thread)));
  if (projects.length === 0) return label;
  const names = projects.map(({ title }) => m(title)).join(", ");
  return `${label}, ${gt`Projects: ${{ projects: names }}`}`;
}

/** ThreadRowLines' hook: the items leadRowLayout added. Undefined for every other one. */
export function leadRowItem(
  token: SidebarRowToken,
  thread: LeadRowThread | undefined,
  content: LeadRowContent,
): ReactNode | undefined {
  if (thread === undefined) return undefined;
  if (token.key === LEAD_PROJECTS_KEY)
    return <LeadProjectStack threadRef={refOf(thread)} size={content.metrics.projectIconSize} />;
  if (token.key === LEAD_STATUS_KEY) return <LeadThreadStatus thread={thread} content={content} />;
  return undefined;
}

/** The lead's own project, and on its corner how many more its threads are in. */
export function LeadProjectStack(props: {
  readonly threadRef: ScopedThreadRef;
  readonly size?: number;
}) {
  const [first, ...others] = useAtomValue(leadProjectsAtom(props.threadRef));
  if (first === undefined) return null;
  const { project, iconFallbacks } = first;
  return (
    <View testID="lead-project-stack">
      <ProjectFavicon
        environmentId={project.environmentId}
        projectTitle={project.title}
        workspaceRoot={project.workspaceRoot}
        faviconPath={project.faviconPath}
        projectIcon={project.projectIcon}
        size={props.size ?? PROJECT_ICON_SIZE}
        fallbackProjects={iconFallbacks}
      />
      {others.length > 0 ? (
        <View className="absolute -bottom-1 -right-1.5 h-3.5 min-w-3.5 items-center justify-center rounded-full border border-border bg-background px-0.5">
          <Text className="font-t3-medium text-[8px] text-foreground-tertiary">
            +{others.length}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function LeadThreadStatus(props: {
  readonly thread: LeadRowThread;
  readonly content: LeadRowContent;
}) {
  const m = useMessages();
  const { metrics, tone } = props.content;
  const { needsYou, label } = leadStatus(
    useAtomValue(leadThreads.countsAtom(refOf(props.thread))),
    leadActivityLabel(props.thread),
    props.thread,
  );
  return (
    <View testID="lead-thread-status" className="min-w-0 flex-row items-center gap-1">
      <SymbolView
        name="point.3.connected.trianglepath.dotted"
        size={metrics.machineIconSize}
        tintColorClassName={needsYou ? "accent-warning-foreground" : tone.icon}
        type="monochrome"
      />
      <Text className={cn("shrink text-xs", tone.text)} numberOfLines={1}>
        {m(label)}
      </Text>
    </View>
  );
}
