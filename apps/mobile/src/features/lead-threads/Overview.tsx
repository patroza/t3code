import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  type Overview,
  OVERVIEW_GROUP_SIZE,
  overviewDetails,
  overviewShowsAllAtom,
} from "@t3tools/client-runtime/state/lead-row";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { leadProjectIndexAtom } from "../../state/leadThreads";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { LeadProjectStack } from "./leadRow";
import { ChildRow } from "./LeadThreadDock";

export function OverviewHeading(props: { readonly label: string; readonly count?: number }) {
  return (
    <Text accessibilityRole="header" className="px-1 text-xs text-foreground-muted">
      {[props.label, props.count].filter(Boolean).join(" ")}
    </Text>
  );
}

/** One part of what is going on, below what needs the user. */
export function OverviewGroup(props: {
  readonly group: Overview["groups"][number];
  readonly onOpen: (thread: ScopedThreadRef) => void;
}) {
  const { group, onOpen } = props;
  const m = useMessages();
  const projects = useAtomValue(leadProjectIndexAtom);
  const formatTime = useMessageTimeFormatter();
  const [showsAll, setShowsAll] = useAtom(overviewShowsAllAtom(group.label));
  const rows = showsAll ? group.rows : group.rows.slice(0, OVERVIEW_GROUP_SIZE);
  return (
    <View>
      <OverviewHeading label={m(group.label)} count={group.count} />
      {rows.map((row) => (
        <ChildRow
          key={row.id}
          child={row}
          overview={{
            details: overviewDetails(row, projects, m, formatTime),
            leading:
              row.thread && row.project === null ? (
                <LeadProjectStack threadRef={row.thread} />
              ) : null,
            trailing: row.at && (
              <Text className="shrink-0 text-xs text-foreground-muted">
                <RelativeTime timestamp={row.at} />
              </Text>
            ),
            onOpen,
          }}
        />
      ))}
      {rows.length < group.rows.length ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-[48px] justify-center px-1 active:opacity-70"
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
