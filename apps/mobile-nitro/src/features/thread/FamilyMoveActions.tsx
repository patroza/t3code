/** Fork: ways to the family page from a thread that moves, or whose agent asks to move it. */
import { useAtomValue } from "@effect/atom-react";
import { familyKey } from "@t3tools/client-runtime/state/family-move";
import type { EnvironmentId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FamilyMoveSuggestion } from "@t3tools/contracts/familyLinksFork";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { familyMoves } from "../../state/familyMove.ts";
import { Button } from "../../ui/Button.tsx";

/** Whether the agent asked for more than its own thread, so that this is the card's main answer. */
export function useSuggestsThreads(
  threadRef: ScopedThreadRef,
  threads: FamilyMoveSuggestion | undefined,
): boolean {
  const hasFamily = useAtomValue(familyMoves.hasFamilyAtom(familyKey(threadRef)));
  return hasFamily && threads !== undefined && threads !== "thread";
}

/** On an agent's request: the same page as from the menu, with what the agent suggests. */
export function MoveWithThreads(props: {
  readonly threadRef: ScopedThreadRef;
  readonly turnItemId: TurnItemId;
  readonly destination: EnvironmentId | undefined;
  readonly threads: FamilyMoveSuggestion | undefined;
  readonly disabled: boolean;
  readonly isMain: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { threadRef, turnItemId, destination, threads } = props;
  if (!useAtomValue(familyMoves.hasFamilyAtom(familyKey(threadRef)))) return null;
  return (
    <Button
      label={m(msg("Move with its threads…"))}
      tone={props.isMain ? "primary" : "secondary"}
      fullWidth={props.isMain}
      disabled={props.disabled}
      onPress={() => {
        familyMoves.suggest(threadRef, { turnItemId, destination, choice: threads });
        navigation.push("ThreadHandoff", threadRef);
      }}
    />
  );
}

/** On the notice of a thread that moves as part of its family. */
export function ShowFamilyMove({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (
    <Button
      compact
      label={m(msg("Show the move"))}
      onPress={() => navigation.push("ThreadHandoff", threadRef)}
    />
  );
}
