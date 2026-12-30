import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";

import { providerOptionDescriptors, withoutAgentModePicks } from "./delegatedTaskModes.ts";
import { withWorkspaceModels } from "./OrchestratorMcpService.ts";

/**
 * Fork: a model choice that came with a moved thread, as a link below full access may bring it.
 * An option this machine cannot look up could be the agent's own mode, so that goes too.
 */
export const makeMovedSelection =
  <E>(
    cwd: string,
    readProviders: (
      instanceId: ModelSelection["instanceId"],
    ) => Effect.Effect<ReadonlyArray<ServerProvider>, E>,
  ) =>
  (selection: ModelSelection): Effect.Effect<ModelSelection> => {
    if (!selection.options?.length) return Effect.succeed(selection);
    return readProviders(selection.instanceId).pipe(
      Effect.orElseSucceed(() => []),
      Effect.map((providers) => {
        const descriptors = providerOptionDescriptors(
          withWorkspaceModels(providers, cwd).find(
            ({ instanceId }) => instanceId === selection.instanceId,
          ),
        );
        const known = selection.options?.filter(({ id }) =>
          descriptors.some((descriptor) => descriptor.id === id),
        );
        return { ...selection, options: withoutAgentModePicks(known, descriptors) ?? [] };
      }),
    );
  };
