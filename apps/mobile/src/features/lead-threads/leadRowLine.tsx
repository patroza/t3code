import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { leadActivityLabel, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";

function LeadRowLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly activity: ReturnType<typeof leadActivityLabel>;
  readonly selected: boolean;
}) {
  const m = useMessages();
  const { needsYou, label } = leadStatus(
    useAtomValue(leadThreads.countsAtom(props.threadRef)),
    props.activity,
  );
  return (
    <Text
      testID="lead-thread-status"
      numberOfLines={1}
      className={cn(
        "text-xs",
        props.selected
          ? "text-thread-selected-foreground"
          : needsYou
            ? "text-warning-foreground"
            : "text-foreground-muted",
      )}
    >
      {m(label)}
    </Text>
  );
}

/** ThreadListRow's hook: what a lead's threads are doing, under its title. Null for other rows. */
export function useLeadRowLine(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "runtime" | "pendingBackgroundTasks"
  >,
  selected: boolean,
): ReactNode {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  if (!useIsLeadThread(threadRef)) return null;
  return (
    <LeadRowLine threadRef={threadRef} activity={leadActivityLabel(thread)} selected={selected} />
  );
}
