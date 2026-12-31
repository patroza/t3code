import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  type Overview,
  OVERVIEW_GROUP_SIZE,
  overviewDetails,
  overviewShowsAllAtom,
} from "@t3tools/client-runtime/state/lead-row";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { leadProjectIndexAtom } from "../../state/leadThreads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LeadProjectStack } from "./LeadRow.tsx";
import { ChildRow } from "./LeadThreadDock.tsx";
import { WaitingSince } from "./NeedsYouScreen.tsx";

export function OverviewHeading(props: { readonly label: string; readonly count?: number }) {
  const theme = useTheme();
  return (
    <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 4 }}>
      {[props.label, props.count].filter(Boolean).join(" ")}
    </Text>
  );
}

/** One part of what is going on, below what needs the user. */
export function OverviewGroup(props: {
  readonly group: Overview["groups"][number];
  readonly onOpen: (thread: ScopedThreadRef, title: string) => void;
}) {
  const { group, onOpen } = props;
  const m = useMessages();
  const projects = useAtomValue(leadProjectIndexAtom);
  const [showsAll, setShowsAll] = useAtom(overviewShowsAllAtom(group.label));
  const rows = showsAll ? group.rows : group.rows.slice(0, OVERVIEW_GROUP_SIZE);
  return (
    <View>
      <OverviewHeading label={m(group.label)} count={group.count} />
      {rows.map((row) => (
        <ChildRow
          key={row.id}
          child={row}
          onOpen={({ thread, title }) => thread && onOpen(thread, title)}
          overview={{
            details: overviewDetails(row, projects, m, (iso) => formatMessageTimestamp(iso)),
            leading:
              row.thread && row.project === null ? (
                <LeadProjectStack threadRef={row.thread} opacity={row.receded ? 0.55 : 1} />
              ) : null,
            trailing: row.at && <WaitingSince since={row.at} />,
          }}
        />
      ))}
      {rows.length < group.rows.length ? (
        <Button label={m(msg("Show all"))} tone="text" onPress={() => setShowsAll(true)} />
      ) : null}
    </View>
  );
}
