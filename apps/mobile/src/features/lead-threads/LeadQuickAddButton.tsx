import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { leadThreads } from "../../state/leadThreads";
import { openLeadQuickAdd } from "./quickAddActions";

export const useHasLeads = () =>
  useAtomValue(leadThreads.quickAdd.leadsAtom, (leads) => leads.length > 0);

/**
 * In front of the project buttons above the thread list. Apart from the box, whose composer imports
 * the thread list's layout: it only opens the box, which App mounts.
 */
export function LeadQuickAddButton() {
  const gt = useGT();
  return (
    <Pressable
      testID="lead-quick-add"
      accessibilityRole="button"
      accessibilityLabel={gt`Quick add to a lead`}
      className="size-11 items-center justify-center rounded-2xl bg-subtle active:opacity-70"
      onPress={openLeadQuickAdd}
    >
      <SymbolView name="bolt.circle" size={24} tintColorClassName="accent-icon" />
    </Pressable>
  );
}
