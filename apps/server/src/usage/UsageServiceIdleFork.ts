/**
 * Fork: gives back the memory of a Usage scan. `UsageService` and the readers below it keep every
 * decoded usage record until the server stops, hundreds of MB after one look at Usage.
 * Drop this once upstream evicts idle caches itself (pingdotgg/t3code#59321).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RcRef from "effect/RcRef";
import * as Semaphore from "effect/Semaphore";

import * as UsageService from "./UsageService.ts";

const IDLE_TIME_TO_LIVE = "5 minutes";

/**
 * Builds `usage` on its first use and closes it once idle. Closing saves its caches and the next
 * use reads them back, as a server restart does.
 */
export const releaseWhenIdle = <E, R>(usage: Layer.Layer<UsageService.UsageService, E, R>) =>
  Layer.effect(
    UsageService.UsageService,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const open = yield* Semaphore.make(1);
      const service = yield* RcRef.make({
        acquire: Effect.gen(function* () {
          // Released after the layer's own finalizers, so the next one reads completely saved files.
          yield* Effect.acquireRelease(open.take(1), () => open.release(1));
          // Only a server that cannot read its own settings or secrets fails here.
          return Context.get(yield* Effect.orDie(Layer.build(usage)), UsageService.UsageService);
        }),
        idleTimeToLive: IDLE_TIME_TO_LIVE,
      });
      const use = <A, E>(
        run: (service: UsageService.UsageService["Service"]) => Effect.Effect<A, E>,
      ) => Effect.scoped(Effect.flatMap(RcRef.get(service), run));

      return UsageService.UsageService.of({
        // A scan goes on after its caller left, so what holds the service must outlive the caller too.
        // Untraced: the service's own span covers it.
        readSummary: Effect.fnUntraced(function* (input) {
          const scan = yield* Effect.forkIn(
            use((usage) => usage.readSummary(input)),
            scope,
          );
          return yield* Fiber.join(scan);
        }),
        refreshRates: use((usage) => usage.refreshRates),
        readRates: use((usage) => usage.readRates),
      });
    }),
  );
