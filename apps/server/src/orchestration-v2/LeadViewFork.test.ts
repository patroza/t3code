import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { newestRecord } from "../persistence/leadRecordsFork.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const databaseLayer = SqlitePersistence.layerMemory;
const layer = Layer.mergeAll(
  ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "lead-view" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer, runEffectWorker: false },
        ),
        CommandReceiptStore.layerFromApplicationReceipts.pipe(
          Layer.provide(OrchestrationCommandReceipts.layer),
        ),
        ServerSettings.layerTest({}),
      ),
    ),
  ),
  OrchestrationEventStore.layer,
).pipe(
  Layer.provideMerge(databaseLayer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a lead's small view resumes on its own and never passes for the whole thread", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { eventLogId } = yield* OrchestrationEventStore.OrchestrationEventStore;
    let commands = 0;
    const commandId = () => CommandId.make(`command-${(commands += 1)}`);
    const lead = ThreadId.make("lead");
    const normal = ThreadId.make("normal");
    for (const threadId of [lead, normal]) {
      yield* threads.dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId,
        projectId: ProjectId.make("project"),
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    yield* threads.dispatch({
      type: "thread.tag.set",
      commandId: commandId(),
      threadId: lead,
      tag: LEAD_THREAD_TAG,
      tagged: true,
    });

    const open = Effect.fnUntraced(function* (
      threadId: ThreadId,
      leadView: boolean,
      cursor?: { readonly afterSequence: number; readonly eventLogId: string },
    ) {
      const items = yield* Stream.unwrap(
        subscribeOrchestrationV2Thread({
          threadId,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          ...(leadView ? { leadView } : {}),
          ...cursor,
        }),
      ).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
      );
      const marker = items.at(-1);
      return {
        loaded: items[0]?.kind === "snapshot" ? "whole" : `${items.length - 1} updates`,
        // Absent when the client's own id still holds.
        id: (marker?.kind === "synchronized" ? marker.eventLogId : undefined) ?? cursor?.eventLogId,
      };
    });

    assert.deepEqual(yield* open(normal, true), { loaded: "whole", id: eventLogId });
    assert.deepEqual(yield* open(lead, false), { loaded: "whole", id: eventLogId });
    const small = yield* open(lead, true);
    assert.deepEqual(small, { loaded: "whole", id: `lead:${eventLogId}` });

    const afterSequence = yield* threads.getThreadEventSequence(lead);
    const missed = 300;
    for (let index = 0; index < missed; index += 1) {
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: commandId(),
        threadId: lead,
        title: `Title ${index}`,
      });
    }
    // Far more than upstream's limit, and still a catch-up.
    assert.deepEqual(yield* open(lead, true, { afterSequence, eventLogId: small.id! }), {
      loaded: `${missed} updates`,
      id: `lead:${eventLogId}`,
    });
    // The user asks for the lead's own work, or an older app opens the saved copy.
    assert.deepEqual(yield* open(lead, false, { afterSequence, eventLogId: small.id! }), {
      loaded: "whole",
      id: eventLogId,
    });
    const now = yield* threads.getThreadEventSequence(lead);
    assert.deepEqual(yield* open(lead, false, { afterSequence: now, eventLogId: small.id! }), {
      loaded: "whole",
      id: eventLogId,
    });
    // A whole copy that goes on as the small view counts as one from then on.
    assert.deepEqual(yield* open(lead, true, { afterSequence, eventLogId }), {
      loaded: `${missed} updates`,
      id: `lead:${eventLogId}`,
    });

    // Only the newest record repeats the pull requests, and nothing else is missing or moved.
    for (const number of [1, 2]) {
      yield* threads.dispatch({
        type: "thread.pull-request.link",
        commandId: commandId(),
        threadId: lead,
        host: "github.com",
        repository: "acme/shop",
        number,
        url: `https://github.com/acme/shop/pull/${number}`,
        source: "manual",
      });
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: commandId(),
        threadId: lead,
        title: `After ${number}`,
      });
    }
    const before = yield* threads.getThreadEventSequence(lead);
    const { readAgentEvents } = yield* OrchestrationEventStore.OrchestrationEventStore;
    const range = { threadId: lead, afterSequence, throughSequence: before };
    const newest = yield* newestRecord(yield* SqlClient.SqlClient, range);
    const read = (leanRecordsBefore?: number) =>
      readAgentEvents({ ...range, leanRecordsBefore }).pipe(
        Stream.map(({ sequence, event }) => {
          const { pullRequests, ...payload } = event.payload as Record<string, unknown>;
          return { sequence, type: event.type, payload, pullRequests };
        }),
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
      );
    const whole = yield* read();
    const lean = yield* read(newest);
    assert.deepEqual(
      lean.map((event) => ({ ...event, pullRequests: null })),
      whole.map((event) => ({ ...event, pullRequests: null })),
    );
    const isRecord = ({ type }: { readonly type: string }) => type === "thread.metadata-updated";
    assert.deepEqual(lean.findLast(isRecord), whole.findLast(isRecord));
    assert.lengthOf(whole.findLast(isRecord)?.pullRequests as ReadonlyArray<unknown>, 2);
    assert.lengthOf(
      lean.filter((event) => isRecord(event) && event.pullRequests !== undefined),
      1,
    );

    vi.stubEnv("T3CODE_FEATURE_FLAGS", "lead_small_view=false");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepEqual(yield* open(lead, true, { afterSequence: now, eventLogId: small.id! }), {
      loaded: "whole",
      id: eventLogId,
    });
  }).pipe(Effect.provide(layer)),
);
