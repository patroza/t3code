import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { applyLinkPatch } from "@t3tools/shared/pullRequestLinkPatch";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { applyShellStreamWireOptions } from "./ShellStream.ts";

const link = (number: number, over: Partial<ThreadPullRequestLink> = {}) =>
  ({
    host: "github.com",
    repository: "acme/shop",
    number,
    url: `https://github.com/acme/shop/pull/${number}`,
    source: "agent",
    linkedAt: "2026-12-26T07:00:00.000Z",
    snapshot: null,
    stack: null,
    ...over,
  }) as ThreadPullRequestLink;

const row = (pullRequests: ReadonlyArray<ThreadPullRequestLink>, itemCount: number) =>
  ({
    id: ThreadId.make("lead"),
    projectId: ProjectId.make("project"),
    title: "Lead",
    itemCount,
    pullRequests,
    updatedAt: DateTime.makeUnsafe(itemCount * 60_000),
  }) as unknown as OrchestrationV2ThreadShell;

const encoded = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellStreamItem)),
);

const send = (rows: ReadonlyArray<OrchestrationV2ThreadShell>, acceptLinkPatches: boolean) =>
  applyShellStreamWireOptions(
    Stream.fromIterable<OrchestrationV2ShellStreamItem>([
      {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 2,
          snapshotSequence: 1,
          projects: [],
          threads: [rows[0]!],
          archivedThreads: [],
        } as unknown as OrchestrationV2ShellSnapshot,
      },
      ...rows.slice(1).map((thread, index) => ({
        kind: "thread.updated" as const,
        sequence: index + 2,
        location: "active" as const,
        thread,
      })),
    ]),
    { acceptShellDeltas: true, acceptLinkPatches },
  ).pipe(
    Stream.runCollect,
    Effect.map((items) =>
      Array.from(items).flatMap((item) => (item.kind === "thread.patched" ? [item] : [])),
    ),
  );

it.effect("a row with many pull requests repeats only those that changed", () =>
  Effect.gen(function* () {
    const many = Array.from({ length: 684 }, (_, index) => link(index + 1));
    const changed = many.with(
      300,
      link(301, { url: "https://github.com/acme/shop/pull/301?changed" }),
    );
    const added = [...changed, link(900)];
    const states = [many, changed, added, added.slice(1), added.toReversed()];
    const rows = states.map((links, index) => row(links, index + 1));

    const patches = yield* send(rows, true);
    let held: ReadonlyArray<ThreadPullRequestLink> = many;
    const sent: Array<number | "all"> = [];
    patches.forEach((item, index) => {
      sent.push(item.changedPullRequests?.length ?? "all");
      held =
        item.changedPullRequests === undefined
          ? item.patch.pullRequests!
          : applyLinkPatch(held, item.changedPullRequests);
      assert.deepEqual(held, states[index + 1]);
    });
    // One changed, one new, then two changes a patch cannot say: one gone, and another order.
    assert.deepEqual(sent, [1, 1, "all", "all"]);
    assert.isBelow(encoded(patches[0]!).length, 1_000);

    const older = yield* send(rows, false);
    assert.deepEqual(
      older.map(({ patch, changedPullRequests }) => [
        patch.pullRequests?.length,
        changedPullRequests,
      ]),
      states.slice(1).map((links) => [links.length, undefined]),
    );
  }),
);

it.effect("a turn that changes much of such a row does not repeat it", () =>
  Effect.gen(function* () {
    const links = Array.from({ length: 684 }, (_, index) => link(index + 1));
    const fields = Object.fromEntries(
      Array.from({ length: 14 }, (_, index) => [`field${index}`, 1]),
    );
    const rows = [row(links, 1), { ...row(links, 2), ...fields } as OrchestrationV2ThreadShell];
    const [patch] = yield* send(rows, true);
    assert.isUndefined(patch?.patch.pullRequests);
    assert.isUndefined(patch?.changedPullRequests);
    assert.lengthOf(Object.keys(patch!.patch), 16);
    assert.lengthOf(yield* send(rows, false), 0, "an older client gets the whole row");
  }),
);
