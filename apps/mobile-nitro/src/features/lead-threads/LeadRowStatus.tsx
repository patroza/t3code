import { useAtomValue } from "@effect/atom-react";
import { leadActivityLabel, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Text } from "nitro-ui-renderer";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useTheme } from "../../ui/theme.ts";

function Status(props: {
  readonly threadRef: ScopedThreadRef;
  readonly activity: ReturnType<typeof leadActivityLabel>;
  readonly tone: { readonly muted: string; readonly status: string | null };
  readonly inset: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { needsYou, label } = leadStatus(
    useAtomValue(leadThreads.countsAtom(props.threadRef)),
    props.activity,
  );
  return (
    <Text
      fontSize={13}
      lineHeight={17}
      color={props.tone.status ?? (needsYou ? theme.warningForeground : props.tone.muted)}
      numberOfLines={1}
      layout={{ marginTop: 4, paddingLeft: props.inset }}
    >
      {m(label)}
    </Text>
  );
}

/** ThreadListRow's hook: what a lead's threads are doing, under its title. Nothing on other rows. */
export function LeadRowStatus(props: {
  readonly thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "runtime" | "pendingBackgroundTasks"
  >;
  readonly tone: { readonly muted: string; readonly status: string | null };
  /** Where the title starts, past a project icon. */
  readonly inset: number;
}) {
  const { environmentId, id } = props.thread;
  const threadRef = useMemo(() => ({ environmentId, threadId: id }), [environmentId, id]);
  if (!useAtomValue(leadThreads.isLeadAtom(threadRef))) return null;
  return (
    <Status
      threadRef={threadRef}
      activity={leadActivityLabel(props.thread)}
      tone={props.tone}
      inset={props.inset}
    />
  );
}
