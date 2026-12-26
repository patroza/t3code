import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  leadMenuEntries,
  NO_LEAD_ACTIONS,
  withLeadRowEntries,
} from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { type ComponentProps, useMemo } from "react";

import { Menu } from "../../components/ui/Menu";
import { leadThreads } from "../../state/leadThreads";
import { leadThreadMenu } from "./leadThreadMenu";

const NO_ACTIONS = Atom.make(NO_LEAD_ACTIONS);

/**
 * ThreadListRow's hook: its long-press menu plus the lead entries of the pressed thread. The native
 * menu needs them before it opens, so this wrapper follows them and the row itself does not render.
 */
export function LeadRowMenu({
  thread,
  canOperate,
  ...menu
}: ComponentProps<typeof Menu> & {
  readonly thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId };
  readonly canOperate: boolean;
}) {
  const m = useMessages();
  const ref = { environmentId: thread.environmentId, threadId: thread.id };
  const offered = useAtomValue(canOperate ? leadThreads.actionsAtom(ref) : NO_ACTIONS);
  const actions = useMemo(
    () =>
      withLeadRowEntries<MenuAction, MenuAction>(
        menu.actions,
        leadMenuEntries(offered, m),
        "subactions",
      ),
    [m, menu.actions, offered],
  );
  return (
    <Menu
      {...menu}
      actions={actions}
      onPressAction={(event) => {
        if (!leadThreadMenu.run(ref, event.nativeEvent.event, m)) menu.onPressAction?.(event);
      }}
    />
  );
}
