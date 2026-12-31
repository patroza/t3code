import { useAtomValue } from "@effect/atom-react";
import {
  type Overview,
  OVERVIEW_GROUP_SIZE,
  OVERVIEW_GROUPS,
  OVERVIEW_MACHINES_LABEL,
  overviewDetails,
  type OverviewRow,
} from "@t3tools/client-runtime/state/lead-row";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { leadProjectIndexAtom } from "../../state/leadThreads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LeadProjectStack } from "./LeadRow.tsx";
import { LeadChildRow } from "./LeadThreadDock.tsx";
import { WaitingSince } from "./NeedsYouScreen.tsx";

type OpenThread = (thread: ScopedThreadRef, title: string) => void;

const keyOf = ({ environmentId, threadId }: ScopedThreadRef) => `${environmentId}:${threadId}`;
const MACHINE_LAYOUT = {
  minHeight: 44,
  flexDirection: "row",
  alignItems: "center",
  gap: 10,
  paddingHorizontal: 4,
} as const;

export function OverviewHeading(props: { readonly label: string; readonly count?: number }) {
  const theme = useTheme();
  return (
    <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 4 }}>
      {[props.label, props.count].filter(Boolean).join(" ")}
    </Text>
  );
}

function Row({ row, onOpen }: { readonly row: OverviewRow; readonly onOpen: OpenThread }) {
  const m = useMessages();
  const projects = useAtomValue(leadProjectIndexAtom);
  return (
    <LeadChildRow
      child={row}
      details={overviewDetails(row, projects, m, (iso) => formatMessageTimestamp(iso))}
      leading={
        row.project === null ? (
          <LeadProjectStack threadRef={row.thread} opacity={row.receded ? 0.55 : 1} />
        ) : null
      }
      trailing={row.at === null ? null : <WaitingSince since={row.at} />}
      onPress={() => onOpen(row.thread, row.title)}
    />
  );
}

function Group(props: {
  readonly label: string;
  readonly rows: ReadonlyArray<OverviewRow>;
  readonly onOpen: OpenThread;
}) {
  const m = useMessages();
  const { rows } = props;
  const [showsAll, setShowsAll] = useState(false);
  if (rows.length === 0) return null;
  const shown = showsAll ? rows : rows.slice(0, OVERVIEW_GROUP_SIZE);
  return (
    <View>
      <OverviewHeading label={props.label} count={rows.length} />
      {shown.map((row) => (
        <Row key={keyOf(row.thread)} row={row} onOpen={props.onOpen} />
      ))}
      {shown.length < rows.length ? (
        <Button label={m(msg("Show all"))} tone="text" onPress={() => setShowsAll(true)} />
      ) : null}
    </View>
  );
}

/** What is going on, below what needs the user. A group without threads takes no room. */
export function OverviewGroups(props: {
  readonly overview: Overview;
  readonly onOpen: OpenThread;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { overview, onOpen } = props;
  const { machines } = overview;
  return (
    <View layout={{ gap: 16 }}>
      {OVERVIEW_GROUPS.map(({ key, label }) => (
        <Group key={key} label={m(label)} rows={overview[key]} onOpen={onOpen} />
      ))}
      {machines.length === 0 ? null : (
        <View>
          <OverviewHeading label={m(OVERVIEW_MACHINES_LABEL)} count={machines.length} />
          {machines.map(({ environmentId, label, status, leads }) => (
            <View key={environmentId}>
              <View layout={MACHINE_LAYOUT}>
                <Text
                  fontSize={14}
                  color={theme.foreground}
                  numberOfLines={1}
                  layout={{ flexShrink: 1 }}
                >
                  {label}
                </Text>
                <Text fontSize={12} color={theme.muted} layout={{ flexShrink: 0 }}>
                  {status(m)}
                </Text>
              </View>
              {leads.map(({ thread, title }) => (
                <LeadChildRow
                  key={keyOf(thread)}
                  child={{ title, mark: null, receded: true }}
                  details=""
                  onPress={() => onOpen(thread, title)}
                />
              ))}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
