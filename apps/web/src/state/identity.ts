import {
  createIdentityClaimPersonIdByEnvironmentAtom,
  createIdentityClaimRequiredAtom,
  createIdentityEnvironmentAtoms,
} from "@t3tools/client-runtime/state/identity";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";

export const identityEnvironment = createIdentityEnvironmentAtoms(connectionAtomRuntime);

export const identityClaimRequiredEnvironmentIdsAtom = createIdentityClaimRequiredAtom({
  identity: identityEnvironment,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
}).pipe(Atom.withLabel("web-identity-claim-required-environments"));

const EMPTY_CLAIM_INPUT = {} as const;

export const identityClaimPersonIdByEnvironmentAtom = createIdentityClaimPersonIdByEnvironmentAtom({
  identity: identityEnvironment,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
}).pipe(Atom.withLabel("web-identity-claim-person-by-environment"));

/** Environments whose server has an identity map; ownership UI only appears for them. */
export const identityEnabledEnvironmentIdsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const enabled = new Set<string>();
  for (const environmentId of catalog.entries.keys()) {
    const snapshot = Option.getOrNull(
      AsyncResult.value(
        get(
          identityEnvironment.snapshot({
            environmentId: environmentId as EnvironmentId,
            input: EMPTY_CLAIM_INPUT,
          }),
        ),
      ),
    );
    if (snapshot?.enabled === true) enabled.add(environmentId);
  }
  return enabled;
}).pipe(Atom.withLabel("web-identity-enabled-environments"));
