import { useAtomValue } from "@effect/atom-react";
import {
  LEAD_PROJECTS_KEY,
  LEAD_STATUS_KEY,
  leadRowLayout,
} from "@t3tools/client-runtime/state/lead-row";
import { leadActivityLabel, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import { Text, View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { leadProjectsAtom, leadThreads, useIsLeadThread } from "../../state/leadThreads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useTheme } from "../../ui/theme.ts";

export type LeadRowThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "runtime" | "hasPendingUserInput" | "pendingBackgroundTasks"
>;

/** How ThreadRowLines draws the items around these two. */
interface LeadRowLook {
  readonly color: string;
  readonly opacity: number;
}

const PROJECT_ICON_SIZE = 20;
const COUNT_LAYOUT = {
  position: "absolute",
  right: -6,
  bottom: -4,
  height: 14,
  borderWidth: 1,
  minWidth: 14,
  paddingHorizontal: 2,
  alignItems: "center",
  justifyContent: "center",
} as const;
const STATUS_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const STATUS_TEXT_LAYOUT = { flexShrink: 1 } as const;

const refOf = (thread: LeadRowThread) => ({
  environmentId: thread.environmentId,
  threadId: thread.id,
});

/** ThreadRowLines' hook: the user's row layout, with a lead's own two items in it. */
export function useLeadRowLayout(
  thread: LeadRowThread | undefined,
  layout: SidebarRowLayout,
): SidebarRowLayout {
  return useIsLeadThread(thread === undefined ? null : refOf(thread))
    ? leadRowLayout(layout)
    : layout;
}

/** ThreadRowLines' hook: the items leadRowLayout added. Undefined for every other one. */
export function leadRowItem(
  token: SidebarRowToken,
  thread: LeadRowThread | undefined,
  look: LeadRowLook,
): ReactNode | undefined {
  if (thread === undefined) return undefined;
  if (token.key === LEAD_PROJECTS_KEY) {
    return <LeadProjectStack thread={thread} opacity={look.opacity} />;
  }
  if (token.key === LEAD_STATUS_KEY) return <LeadThreadStatus thread={thread} look={look} />;
  return undefined;
}

/** The lead's own project, and on its corner how many more its threads are in. */
function LeadProjectStack(props: { readonly thread: LeadRowThread; readonly opacity: number }) {
  const theme = useTheme();
  const [first, ...others] = useAtomValue(leadProjectsAtom(refOf(props.thread)));
  if (first === undefined) return null;
  const { project, iconFallbacks } = first;
  return (
    <View>
      <ProjectFavicon
        environmentId={project.environmentId}
        projectTitle={project.title}
        workspaceRoot={project.workspaceRoot}
        faviconPath={project.faviconPath}
        projectIcon={project.projectIcon}
        size={PROJECT_ICON_SIZE}
        opacity={props.opacity}
        fallbackProjects={iconFallbacks}
      />
      {others.length > 0 ? (
        <View
          layout={COUNT_LAYOUT}
          style={{
            background: theme.screen,
            borderColor: theme.border,
            cornerRadius: 7,
          }}
        >
          <Text fontSize={8} fontWeight="medium" color={theme.muted}>
            {`+${others.length}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function LeadThreadStatus({ thread, look }: { thread: LeadRowThread; look: LeadRowLook }) {
  const theme = useTheme();
  const m = useMessages();
  const { needsYou, label } = leadStatus(
    useAtomValue(leadThreads.countsAtom(refOf(thread))),
    leadActivityLabel(thread),
    thread.hasPendingUserInput,
  );
  return (
    <View layout={STATUS_LAYOUT}>
      <Icon
        name="point.3.connected.trianglepath.dotted"
        size={13}
        color={needsYou ? theme.warningForeground : look.color}
        opacity={look.opacity}
      />
      <Text
        fontSize={13}
        lineHeight={17}
        color={look.color}
        numberOfLines={1}
        layout={STATUS_TEXT_LAYOUT}
        style={{ opacity: look.opacity }}
      >
        {m(label)}
      </Text>
    </View>
  );
}
