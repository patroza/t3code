import { useAtom } from "@effect/atom-react";
import {
  type Overview,
  OVERVIEW_GROUP_SIZE,
  overviewDetails,
  overviewShowsAllAtom,
} from "@t3tools/client-runtime/state/lead-row";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useLeadProjectIndex } from "../../state/leadThreads";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { LeadProjectStack } from "./LeadRow";
import { ChildRows, GROUP_HEADING_CLASS_NAME } from "./LeadThreadPanel";

/** One part of what is going on, below what needs the user. */
export function OverviewGroup({
  group,
  onOpen,
}: {
  group: Overview["groups"][number];
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const projects = useLeadProjectIndex();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [showsAll, setShowsAll] = useAtom(overviewShowsAllAtom(group.label));
  const label = m(group.label);
  const rows = showsAll ? group.rows : group.rows.slice(0, OVERVIEW_GROUP_SIZE);
  return (
    <section aria-label={label}>
      <h3 className={GROUP_HEADING_CLASS_NAME}>
        <span>{label}</span>
        <span className="tabular-nums">{group.count}</span>
      </h3>
      <ChildRows
        label={label}
        rows={rows}
        onOpen={({ thread }) => thread && onOpen(thread)}
        overview={(row) => ({
          details: overviewDetails(row, projects, m, (iso) =>
            formatDateTimeTimestamp(iso, timestampFormat),
          ),
          leading:
            row.thread && row.project === null ? <LeadProjectStack threadRef={row.thread} /> : null,
          trailing: row.at && (
            <time dateTime={row.at} className="shrink-0 text-muted-foreground tabular-nums">
              <RelativeTimeLabel timestamp={row.at} />
            </time>
          ),
        })}
      />
      {rows.length < group.rows.length ? (
        <Button size="xs" variant="ghost" className="max-sm:h-11" onClick={() => setShowsAll(true)}>
          <T>Show all</T>
        </Button>
      ) : null}
    </section>
  );
}
