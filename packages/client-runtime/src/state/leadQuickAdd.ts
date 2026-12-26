/** Fork: quick add, a small box that sends a thought or a screenshot to a lead from anywhere. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";

import {
  type ActiveTurnComposerAction,
  type ComposerDispatchMode,
  resolveComposerDispatchMode,
} from "./composerDispatch.ts";
import { threadKey } from "./entities.ts";
import { presentThreadShell, threadRuntimeIsActive } from "./models.ts";

/** The box's own draft, beside the threads' drafts in each app's store. */
export const LEAD_QUICK_ADD_DRAFT = "lead-quick-add";

export interface QuickAddLead {
  readonly ref: ScopedThreadRef;
  readonly title: string;
  /** Set when the leads are on several machines. */
  readonly machine: string | null;
}

export interface QuickAddSource {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly shell: OrchestrationV2ThreadShell;
}

/** The leads, the one the user wrote to last first. `sentAt` knows of messages still on their way. */
export function quickAddLeads(
  sources: ReadonlyArray<QuickAddSource>,
  sentAt: ReadonlyMap<string, number>,
): ReadonlyArray<QuickAddLead> {
  const severalMachines = new Set(sources.map(({ environmentId }) => environmentId)).size > 1;
  const rows = sources.map(({ environmentId, machine, shell }) => {
    const ref = { environmentId, threadId: shell.id };
    const wroteAt = shell.latestUserAuthoredMessageAt ?? shell.createdAt;
    return {
      lead: { ref, title: shell.title, machine: severalMachines ? machine : null },
      at: Math.max(DateTime.toEpochMillis(wroteAt), sentAt.get(threadKey(ref)) ?? 0),
    };
  });
  return rows.sort((left, right) => right.at - left.at).map(({ lead }) => lead);
}

/** What a message to this thread carries, as the thread's own composer would send it now. */
export function quickAddTurn(
  environmentId: EnvironmentId,
  shell: OrchestrationV2ThreadShell,
  followUpBehavior: ActiveTurnComposerAction,
) {
  const { modelSelection, runtimeMode, runtime } = presentThreadShell(environmentId, shell);
  const settingUp = runtime?.status === "preparing" || runtime?.status === "starting";
  const dispatchMode: ComposerDispatchMode = settingUp
    ? "queue"
    : resolveComposerDispatchMode({
        running: threadRuntimeIsActive(runtime),
        alternateModifier: false,
        activeTurnDefault: followUpBehavior,
      });
  return {
    modelSelection,
    runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    dispatchMode,
  };
}

/** Long enough for the saved thread lists to load, short enough not to hold up a share. */
const LEADS_LOAD_MS = 1_500;

const sameLeads = (left: ReadonlyArray<QuickAddLead>, right: ReadonlyArray<QuickAddLead>) =>
  left.length === right.length &&
  left.every((lead, index) => {
    const other = right[index]!;
    return (
      threadKey(lead.ref) === threadKey(other.ref) &&
      lead.title === other.title &&
      lead.machine === other.machine
    );
  });

export function createLeadQuickAdd(input: {
  readonly sourcesAtom: Atom.Atom<ReadonlyArray<QuickAddSource>>;
  readonly connectedAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  const sentAtAtom = Atom.make<ReadonlyMap<string, number>>(new Map()).pipe(Atom.keepAlive);
  const pickedAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);

  const leadsAtom = Atom.make((get) => quickAddLeads(get(input.sourcesAtom), get(sentAtAtom))).pipe(
    Atom.withEquality(sameLeads),
  );

  /** Where the box sends to. Null when there is no lead, or the picked one is gone. */
  const targetAtom = Atom.make((get): QuickAddLead | null => {
    const leads = get(leadsAtom);
    const picked = get(pickedAtom);
    return (
      (picked === null ? leads[0] : leads.find((lead) => threadKey(lead.ref) === picked)) ?? null
    );
  });

  const pick = (registry: AtomRegistry.AtomRegistry, ref: ScopedThreadRef) =>
    registry.set(pickedAtom, threadKey(ref));

  /** Whether a share can go to a lead. A share that opens the app comes before the thread lists. */
  const hasLeads = (registry: AtomRegistry.AtomRegistry, loadedAtom: Atom.Atom<boolean>) => {
    const answerAtom = Atom.make((get) =>
      get(leadsAtom).length > 0 ? true : get(loadedAtom) ? false : null,
    );
    return new Promise<boolean>((resolve) => {
      let stop = () => {};
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain callback both mobile clients run outside an Effect runtime
      const timer = setTimeout(() => finish(false), LEADS_LOAD_MS);
      const finish = (answer: boolean) => {
        clearTimeout(timer);
        stop();
        resolve(answer);
      };
      stop = registry.subscribe(answerAtom, (answer) => {
        if (answer !== null) finish(answer);
      });
      const now = registry.get(answerAtom);
      if (now !== null) finish(now);
    });
  };

  return {
    leadsAtom,
    hasLeads,
    /** False while a message to the target would wait on this device. */
    targetConnectedAtom: Atom.make((get) => {
      const target = get(targetAtom);
      return target !== null && get(input.connectedAtom(target.ref.environmentId));
    }),
    targetAtom,
    pick,
    /**
     * Fixes the target while the box is open, so a message sent elsewhere never moves it. A draft
     * from last time keeps its lead.
     */
    opened: (registry: AtomRegistry.AtomRegistry, hasDraft: boolean) => {
      if (hasDraft && registry.get(targetAtom) !== null && registry.get(pickedAtom) !== null)
        return;
      const first = registry.get(leadsAtom)[0];
      if (first === undefined) registry.set(pickedAtom, null);
      else pick(registry, first.ref);
    },
    sent: (registry: AtomRegistry.AtomRegistry, ref: ScopedThreadRef, at: number) => {
      registry.set(sentAtAtom, new Map([...registry.get(sentAtAtom), [threadKey(ref), at]]));
      registry.set(pickedAtom, null);
    },
    turn: (
      registry: AtomRegistry.AtomRegistry,
      ref: ScopedThreadRef,
      followUpBehavior: ActiveTurnComposerAction,
    ) => {
      const source = registry
        .get(input.sourcesAtom)
        .find(
          ({ environmentId, shell }) =>
            environmentId === ref.environmentId && shell.id === ref.threadId,
        );
      return source === undefined
        ? null
        : quickAddTurn(ref.environmentId, source.shell, followUpBehavior);
    },
  };
}
