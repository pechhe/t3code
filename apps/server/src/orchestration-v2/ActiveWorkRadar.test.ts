import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { activeWorkRadarNote, formatActiveWorkRadar } from "./ActiveWorkRadar.ts";
import { ProjectionStoreSetupError, type ProjectionStoreV2 } from "./ProjectionStore.ts";

const hour = 60 * 60 * 1000;
const now = 30 * hour;
const ago = (hours: number) => DateTime.makeUnsafe(now - hours * hour);
const shell = (id: string, fields: Partial<OrchestrationV2ThreadShell> = {}) => ({
  ...liveThreadShell(ThreadId.make(id)),
  status: "idle" as const,
  activityRunStatus: null,
  activeRunId: null,
  updatedAt: ago(0),
  ...fields,
});
const mode = { isNoProject: false, managedAgent: false };

type RadarStore = Pick<
  ProjectionStoreV2["Service"],
  "listActiveThreads" | "listActiveShellIndex" | "getShellSnapshot"
>;

const indexEntry = (thread: OrchestrationV2ThreadShell, mayBeLive: boolean) => ({
  ...thread,
  pinOrderKey: null,
  pinnedAt: null,
  snoozedUntil: null,
  hasRemoteTasks: false,
  mayBeLive,
});

const noIndexRead = () => Effect.die("Small, recent candidate sets do not need the live index");

it.effect("reads shells only for unsettled top-level siblings and rechecks active state", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const self = shell("self");
    const sibling = shell("sibling");
    const archived = shell("archived in between", { archivedAt: ago(0) });
    const deleted = shell("deleted in between", { deletedAt: ago(0) });
    const old = shell("old idle", { updatedAt: ago(24.001) });
    const candidates = [
      self,
      shell("settled", { settledOverride: "settled" }),
      shell("child", {
        lineage: {
          rootThreadId: self.id,
          parentThreadId: self.id,
          relationshipToParent: "subagent",
        },
      }),
      shell("linked child", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("remote"),
          threadId: ThreadId.make("remote-parent"),
          title: "Remote parent",
        },
      }),
      shell("different project", { projectId: ProjectId.make("other") }),
      archived,
      deleted,
      old,
      sibling,
    ];
    const store: RadarStore = {
      listActiveThreads: (projectId) =>
        Effect.sync(() => {
          assert.equal(projectId, self.projectId);
          return candidates;
        }),
      listActiveShellIndex: () => Effect.succeed([indexEntry(old, false)]),
      getShellSnapshot: (options) =>
        Effect.sync(() => {
          assert.deepEqual(options, {
            location: "active",
            threadIds: [archived.id, deleted.id, sibling.id],
          });
          return {
            schemaVersion: 2,
            snapshotSequence: 1,
            threads: [archived, deleted, sibling],
            archivedThreads: [],
          };
        }),
    };
    assert.equal(
      (yield* activeWorkRadarNote(store, self, mode)).split("\n").slice(1).join("\n"),
      "- sibling [idle]",
    );
  }),
);

it.effect("fetches old possibly live siblings and only the newest twenty other siblings", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const self = shell("self");
    const oldIdle = shell("old idle", { updatedAt: ago(25) });
    const oldLive = shell("old live", { updatedAt: ago(26), status: "running" });
    const recentLive = shell("recent live", { updatedAt: ago(23), status: "waiting" });
    const recent = Array.from({ length: 25 }, (_, index) =>
      shell(`recent ${index}`, { updatedAt: ago(index / 2) }),
    );
    const candidates = [oldIdle, ...recent.toReversed(), recentLive, oldLive];
    const requested: ThreadId[] = [];
    const store: RadarStore = {
      listActiveThreads: () => Effect.succeed(candidates),
      listActiveShellIndex: () =>
        Effect.succeed([
          indexEntry(oldIdle, false),
          indexEntry(oldLive, true),
          indexEntry(recentLive, true),
        ]),
      getShellSnapshot: (options) =>
        Effect.sync(() => {
          requested.push(...(options?.threadIds ?? []));
          return {
            schemaVersion: 2,
            snapshotSequence: 1,
            threads: candidates.filter(({ id }) => requested.includes(id)),
            archivedThreads: [],
          };
        }),
    };
    const note = yield* activeWorkRadarNote(store, self, mode);
    assert.lengthOf(requested, 22);
    assert.sameMembers(requested, [
      oldLive.id,
      recentLive.id,
      ...recent.slice(0, 20).map(({ id }) => id),
    ]);
    assert.deepEqual(note.split("\n").slice(1, 3), [
      "- recent live [waiting]",
      "- old live [running]",
    ]);
  }),
);

it("shows live threads first, then most recent, and caps the output at ten siblings", () => {
  const rows = Array.from({ length: 12 }, (_, index) =>
    shell(`idle ${index}`, { updatedAt: ago(index) }),
  );
  const liveOld = shell("old live", { status: "running", updatedAt: ago(25) });
  const liveNew = shell("new live", {
    status: "completed",
    activityRunStatus: "starting",
    updatedAt: ago(2),
  });
  const lines = formatActiveWorkRadar([...rows.toReversed(), liveOld, liveNew], now).split("\n");
  assert.lengthOf(lines, 11);
  assert.deepEqual(lines.slice(1, 5), [
    "- new live [starting]",
    "- old live [running]",
    "- idle 0 [idle]",
    "- idle 1 [idle]",
  ]);
  assert.equal(lines.at(-1), "- idle 7 [idle]");
});

it("formats branch, worktree, Forge item and focus without showing stale idle notes", () => {
  const note = { note: "editing parser", updatedAt: ago(8) };
  const rows = [
    shell("live\nwork", {
      status: "waiting",
      updatedAt: ago(8),
      workFocus: note,
      branch: "topic/parser",
      worktreePath: "/tmp/ignored",
      workItem: { itemId: "item", number: 17, origin: "https://forge.example" },
    }),
    shell("recent activity", {
      updatedAt: ago(6),
      workFocus: note,
      worktreePath: "/tmp/checkout/",
    }),
    shell("recent focus", { updatedAt: ago(7), workFocus: { ...note, updatedAt: ago(6) } }),
    shell("stale focus", { updatedAt: ago(6.01), workFocus: note }),
    shell("idle boundary", { updatedAt: ago(24) }),
  ];
  assert.deepEqual(formatActiveWorkRadar(rows, now).split("\n"), [
    "Other active threads in this project (advisory — nothing is locked):",
    "- live work [waiting] (Forge #17, topic/parser) — touching: editing parser",
    "- recent activity [idle] (checkout) — touching: editing parser",
    "- stale focus [idle]",
    "- recent focus [idle] — touching: editing parser",
    "- idle boundary [idle]",
  ]);
});

it.effect("returns no note when alone or when a shell read fails", () =>
  Effect.gen(function* () {
    const self = shell("self");
    let shellReads = 0;
    const getShellSnapshot: RadarStore["getShellSnapshot"] = () =>
      Effect.suspend(() => {
        shellReads += 1;
        return Effect.fail(new ProjectionStoreSetupError({ cause: "shell unavailable" }));
      });
    assert.equal(
      yield* activeWorkRadarNote(
        {
          listActiveThreads: () => Effect.succeed([self]),
          listActiveShellIndex: noIndexRead,
          getShellSnapshot,
        },
        self,
        mode,
      ),
      "",
    );
    assert.equal(shellReads, 0);
    assert.equal(
      yield* activeWorkRadarNote(
        {
          listActiveThreads: () => Effect.succeed([shell("sibling")]),
          listActiveShellIndex: noIndexRead,
          getShellSnapshot,
        },
        self,
        mode,
      ),
      "",
    );
    assert.equal(shellReads, 1);
  }),
);
