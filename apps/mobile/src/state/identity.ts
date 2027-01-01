import {
  createIdentityClaimPersonIdByEnvironmentAtom,
  createIdentityClaimRequiredAtom,
  createIdentityEnvironmentAtoms,
} from "@t3tools/client-runtime/state/identity";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";

export const identityEnvironment = createIdentityEnvironmentAtoms(connectionAtomRuntime);

export const identityClaimRequiredEnvironmentIdsAtom = createIdentityClaimRequiredAtom({
  identity: identityEnvironment,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
}).pipe(Atom.withLabel("mobile-identity-claim-required-environments"));

export const identityClaimPersonIdByEnvironmentAtom = createIdentityClaimPersonIdByEnvironmentAtom({
  identity: identityEnvironment,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
}).pipe(Atom.withLabel("mobile-identity-claim-person-by-environment"));
