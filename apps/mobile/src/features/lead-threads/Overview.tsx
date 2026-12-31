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
import { T, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { leadProjectIndexAtom } from "../../state/leadThreads";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { LeadProjectStack } from "./leadRow";
import { LeadChildRow } from "./LeadThreadDock";

type OpenThread = (thread: ScopedThreadRef) => void;

const keyOf = ({ environmentId, threadId }: ScopedThreadRef) =>
  scopedThreadKey(environmentId, threadId);

export function OverviewHeading(props: { readonly label: string; readonly count?: number }) {
  return (
    <Text accessibilityRole="header" className="px-1 text-xs text-foreground-muted">
      {[props.label, props.count].filter(Boolean).join(" ")}
    </Text>
  );
}

function Row({ row, onOpen }: { readonly row: OverviewRow; readonly onOpen: OpenThread }) {
  const m = useMessages();
  const projects = useAtomValue(leadProjectIndexAtom);
  const formatTime = useMessageTimeFormatter();
  return (
    <LeadChildRow
      child={row}
      details={overviewDetails(row, projects, m, formatTime)}
      leading={row.project === null ? <LeadProjectStack threadRef={row.thread} /> : null}
      trailing={
        row.at === null ? null : (
          <Text className="shrink-0 text-xs text-foreground-muted">
            <RelativeTime timestamp={row.at} />
          </Text>
        )
      }
      onPress={() => onOpen(row.thread)}
    />
  );
}

function Group(props: {
  readonly label: string;
  readonly rows: ReadonlyArray<OverviewRow>;
  readonly onOpen: OpenThread;
}) {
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
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center px-1 active:opacity-70"
          onPress={() => setShowsAll(true)}
        >
          <Text className="font-t3-bold text-xs">
            <T>Show all</T>
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** What is going on, below what needs the user. A group without threads takes no room. */
export function OverviewGroups(props: {
  readonly overview: Overview;
  readonly onOpen: OpenThread;
}) {
  const m = useMessages();
  const { overview, onOpen } = props;
  const { machines } = overview;
  return (
    <>
      {OVERVIEW_GROUPS.map(({ key, label }) => (
        <Group key={key} label={m(label)} rows={overview[key]} onOpen={onOpen} />
      ))}
      {machines.length === 0 ? null : (
        <View>
          <OverviewHeading label={m(OVERVIEW_MACHINES_LABEL)} count={machines.length} />
          {machines.map(({ environmentId, label, status, leads }) => (
            <View key={environmentId}>
              <View className="min-h-11 flex-row items-center gap-2.5 px-1">
                <Text textRole="footnote" className="min-w-0 shrink" numberOfLines={1}>
                  {label}
                </Text>
                <Text className="shrink-0 text-xs text-foreground-muted">{status(m)}</Text>
              </View>
              {leads.map(({ thread, title }) => (
                <LeadChildRow
                  key={keyOf(thread)}
                  child={{ title, mark: null, receded: true }}
                  details=""
                  onPress={() => onOpen(thread)}
                />
              ))}
            </View>
          ))}
        </View>
      )}
    </>
  );
}
