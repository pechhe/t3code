import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  disableSpaceConfig,
  enableSpaceConfig,
  filterSpaceGroups,
  forgetRememberedThread,
  intersectProjectScopes,
  mergeUnappliedCheckouts,
  planSettlementDefaults,
  recordSettlementOutcome,
  resolveActiveSpaceKey,
  resolveMissingThreadFallback,
  resolveMissingThreadSpace,
  resolveSpaceDraftEnvMode,
  resolveSpaceInboxFilter,
  resolveSpaceLaunch,
  resolveSpaceMembership,
  resolveSpaceProjectKeys,
  projectHidesGitControls,
  resolveSpaceRestoreTarget,
  spaceHidesGitControls,
  spaceMemoryKey,
  spaceNeedsAttention,
  spaceOfProject,
  spaceSearchProjectIds,
  spacesNeedingAttention,
  type SidebarSpaceConfigs,
  type SpaceAttentionSignal,
  type SpaceGroup,
} from "./sidebarSpaces.logic";
import {
  resolveLaunchRouteProject,
  resolveRouteSpaceProject,
  type SpaceRouteThread,
} from "./spaceRoute.logic";

const ref = (environmentId: string, projectId: string) => ({ environmentId, projectId });

const routeThread = (environmentId: string, id: string, projectId: string) =>
  ({
    environmentId,
    id,
    projectId,
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as unknown as SpaceRouteThread;

// Homebase has a checkout on the Mac and the VPS; t3code and yardsmith live in Coding.
const groups: SpaceGroup<ReturnType<typeof ref>>[] = [
  {
    projectKey: "t3code",
    environmentId: "mac",
    id: "t3",
    archived: false,
    memberProjectRefs: [ref("mac", "t3")],
  },
  {
    projectKey: "homebase",
    environmentId: "mac",
    id: "home-mac",
    archived: false,
    memberProjectRefs: [ref("mac", "home-mac"), ref("vps", "home-vps")],
  },
  {
    projectKey: "yardsmith",
    environmentId: "vps",
    id: "yard",
    archived: true,
    memberProjectRefs: [ref("vps", "yard")],
  },
];

const on = enableSpaceConfig(undefined);
const configs: SidebarSpaceConfigs = { homebase: on };
const membership = resolveSpaceMembership(groups, configs);

describe("space configs", () => {
  it("turns on with Git hidden and no machine written yet", () => {
    expect(on).toEqual({
      enabled: true,
      hideGitControls: true,
      settlementAppliedEnvironmentIds: [],
      settlementUnapplied: [],
    });
  });

  it("keeps written machines across off and on again, but drops the notice when off", () => {
    const written = {
      ...on,
      settlementAppliedEnvironmentIds: ["mac"],
      settlementUnapplied: [{ environmentId: "vps", label: "VPS", reason: "failed" as const }],
    };
    const off = disableSpaceConfig(written);
    expect(off.enabled).toBe(false);
    expect(off.settlementUnapplied).toEqual([]);
    expect(enableSpaceConfig(off).settlementAppliedEnvironmentIds).toEqual(["mac"]);
  });

  it("keeps the companion choice when turned off and on", () => {
    const shown = { ...on, hideGitControls: false };
    expect(enableSpaceConfig(disableSpaceConfig(shown)).hideGitControls).toBe(false);
  });

  it("hides Git only while the space is on", () => {
    expect(spaceHidesGitControls(on)).toBe(true);
    expect(spaceHidesGitControls({ ...on, hideGitControls: false })).toBe(false);
    expect(spaceHidesGitControls(disableSpaceConfig(on))).toBe(false);
    expect(spaceHidesGitControls(undefined)).toBe(false);
  });

  it("starts new drafts in place only when the space hides Git", () => {
    expect(resolveSpaceDraftEnvMode(on, "worktree")).toBe("local");
    expect(resolveSpaceDraftEnvMode({ ...on, hideGitControls: false }, "worktree")).toBe(
      "worktree",
    );
    expect(resolveSpaceDraftEnvMode(undefined, "worktree")).toBe("worktree");
  });

  it("hides branch UI only for projects in a space with Git hidden", () => {
    expect(projectHidesGitControls(membership, configs, ref("vps", "home-vps"))).toBe(true);
    expect(projectHidesGitControls(membership, configs, ref("mac", "t3"))).toBe(false);
    const shown = { homebase: { ...on, hideGitControls: false } };
    const shownMembership = resolveSpaceMembership(groups, shown);
    expect(projectHidesGitControls(shownMembership, shown, ref("vps", "home-vps"))).toBe(false);
  });

  it("names Coding and the spaces with distinct memory keys", () => {
    expect(spaceMemoryKey(null)).not.toBe(spaceMemoryKey("homebase"));
    expect(spaceMemoryKey("")).not.toBe(spaceMemoryKey(null));
  });
});

describe("membership and partition", () => {
  it("puts every checkout of a separate group in its space and the rest in Coding", () => {
    expect(membership.separateKeys).toEqual(["homebase"]);
    expect(spaceOfProject(membership, ref("vps", "home-vps"))).toBe("homebase");
    expect(spaceOfProject(membership, ref("mac", "t3"))).toBeNull();
    // A project the sidebar has not grouped yet, such as No project, stays in Coding.
    expect(spaceOfProject(membership, ref("mac", "scratch"))).toBeNull();
  });

  it("ignores disabled configs and groups with no checkout", () => {
    const off = resolveSpaceMembership(groups, { homebase: disableSpaceConfig(on) });
    expect(off.separateKeys).toEqual([]);
    const empty = resolveSpaceMembership([{ projectKey: "gone", memberProjectRefs: [] }], {
      gone: on,
    });
    expect(empty.separateKeys).toEqual([]);
  });

  it("never makes No project a space, even when a config's key collides with its group", () => {
    const scratch = resolveSpaceMembership(
      [
        ...groups,
        { projectKey: "\0no-project", isScratch: true, memberProjectRefs: [ref("mac", "scratch")] },
      ],
      { homebase: on, "\0no-project": on },
    );
    expect(scratch.separateKeys).toEqual(["homebase"]);
    expect(spaceOfProject(scratch, ref("mac", "scratch"))).toBeNull();
    expect(resolveSpaceProjectKeys(scratch, null)!.has("mac:scratch")).toBe(true);
  });

  it("leaves the sidebar unpartitioned while no space is on", () => {
    expect(resolveSpaceProjectKeys(resolveSpaceMembership(groups, {}), null)).toBeNull();
  });

  it("gives the space and Coding disjoint project keys", () => {
    const space = resolveSpaceProjectKeys(membership, "homebase")!;
    const coding = resolveSpaceProjectKeys(membership, null)!;
    expect([...space]).toEqual(["mac:home-mac", "vps:home-vps"]);
    expect([...coding]).toEqual(["mac:t3", "vps:yard"]);
    expect([...space].some((key) => coding.has(key))).toBe(false);
  });

  it("narrows by Coding's own scope after the partition", () => {
    const coding = resolveSpaceProjectKeys(membership, null);
    expect(intersectProjectScopes(null, null)).toBeNull();
    expect([...intersectProjectScopes(coding, null)!]).toEqual(["mac:t3", "vps:yard"]);
    expect([...intersectProjectScopes(null, new Set(["mac:t3"]))!]).toEqual(["mac:t3"]);
    // A stale scope naming a separate project cannot pull it back into Coding.
    expect([...intersectProjectScopes(coding, new Set(["mac:t3", "mac:home-mac"]))!]).toEqual([
      "mac:t3",
    ]);
  });

  it("filters groups to the space's own or to Coding's", () => {
    expect(filterSpaceGroups(groups, membership, "homebase").map((g) => g.projectKey)).toEqual([
      "homebase",
    ]);
    expect(filterSpaceGroups(groups, membership, null).map((g) => g.projectKey)).toEqual([
      "t3code",
      "yardsmith",
    ]);
    expect(filterSpaceGroups(groups, resolveSpaceMembership(groups, {}), null)).toBe(groups);
  });

  it("searches only the active space's project ids", () => {
    const refs = groups.flatMap((group) => group.memberProjectRefs);
    expect(spaceSearchProjectIds(refs, null)).toBeNull();
    expect(spaceSearchProjectIds(refs, resolveSpaceProjectKeys(membership, "homebase"))).toEqual([
      "home-mac",
      "home-vps",
    ]);
  });

  it("keeps the inbox filter for Coding and lists everything in a space", () => {
    expect(resolveSpaceInboxFilter(null, "champions")).toBe("champions");
    expect(resolveSpaceInboxFilter("homebase", "champions")).toBe("all");
  });
});

describe("active space", () => {
  it("follows the route's project, whatever tab was stored", () => {
    expect(
      resolveActiveSpaceKey({
        membership,
        routeProject: ref("vps", "home-vps"),
        storedSpace: null,
      }),
    ).toBe("homebase");
    expect(
      resolveActiveSpaceKey({
        membership,
        routeProject: ref("mac", "t3"),
        storedSpace: "homebase",
      }),
    ).toBeNull();
  });

  it("keeps the stored tab on routes without a thread, unless its space is gone", () => {
    expect(resolveActiveSpaceKey({ membership, routeProject: null, storedSpace: "homebase" })).toBe(
      "homebase",
    );
    expect(
      resolveActiveSpaceKey({ membership, routeProject: null, storedSpace: "removed" }),
    ).toBeNull();
  });

  it("reads the route project from an open draft, else the listed thread", () => {
    const threads = [routeThread("mac", "listed", "t3")];
    const listed = { environmentId: "mac", threadId: "listed" };
    expect(
      resolveRouteSpaceProject({ draft: ref("vps", "home-vps"), thread: null, threads }),
    ).toEqual(ref("vps", "home-vps"));
    // A promoted draft hands over to its thread.
    expect(
      resolveRouteSpaceProject({
        draft: { ...ref("vps", "home-vps"), promotedTo: { threadId: "t" } },
        thread: listed,
        threads,
      }),
    ).toEqual(ref("mac", "t3"));
    expect(resolveRouteSpaceProject({ draft: null, thread: null, threads })).toBeNull();
  });

  it("puts a delegated child in its listed parent's space for both New thread and Cmd+N", () => {
    // A Homebase thread delegated a task that runs in t3code, a Coding project.
    const parent = routeThread("mac", "parent", "home-mac");
    const child = {
      ...routeThread("mac", "child", "t3"),
      delegatedFrom: {
        environmentId: EnvironmentId.make("mac"),
        threadId: ThreadId.make("parent"),
      },
    } as SpaceRouteThread;
    const threads = [parent, child];
    const sidebar = resolveRouteSpaceProject({
      draft: null,
      thread: { environmentId: "mac", threadId: "child" },
      threads,
    });
    const shortcut = resolveLaunchRouteProject(
      { activeThread: { ...ref("mac", "t3"), id: "child" }, activeDraftThread: null },
      threads,
    );
    expect(sidebar).toEqual(ref("mac", "home-mac"));
    expect(shortcut).toEqual(sidebar);
    const spaceOf = (project: typeof sidebar) =>
      resolveActiveSpaceKey({ membership, routeProject: project, storedSpace: null });
    expect(spaceOf(shortcut)).toBe("homebase");
    expect(spaceOf(shortcut)).toBe(spaceOf(sidebar));
  });

  it("reads Cmd+N's route from the open draft when no thread shows", () => {
    expect(resolveLaunchRouteProject({ activeDraftThread: ref("vps", "home-vps") }, [])).toEqual(
      ref("vps", "home-vps"),
    );
    expect(resolveLaunchRouteProject({ activeThread: ref("mac", "t3") }, [])).toEqual(
      ref("mac", "t3"),
    );
  });
});

describe("resolveSpaceLaunch", () => {
  const launch = (
    space: string | null,
    context: Parameters<typeof resolveSpaceLaunch>[0]["context"],
  ) => resolveSpaceLaunch({ membership, space, groups, context });

  it("starts a space draft in the space's project, on the viewed thread's machine", () => {
    expect(
      launch("homebase", { activeThread: ref("vps", "home-vps"), defaultProjectRef: null }),
    ).toEqual({ kind: "space", projectRef: ref("vps", "home-vps") });
    expect(
      launch("homebase", { activeThread: ref("vps", "yard"), defaultProjectRef: null }),
    ).toEqual({ kind: "space", projectRef: ref("vps", "home-vps") });
    expect(launch("homebase", { defaultProjectRef: ref("mac", "t3") })).toEqual({
      kind: "space",
      projectRef: ref("mac", "home-mac"),
    });
  });

  it("returns nothing for a space with no group", () => {
    expect(launch("removed", { defaultProjectRef: null })).toBeNull();
  });

  it("keeps Coding's context when nothing points at a space", () => {
    const context = { activeThread: ref("mac", "t3"), defaultProjectRef: ref("mac", "t3") };
    expect(launch(null, context)).toEqual({
      kind: "coding",
      groupCount: 2,
      openGroupCount: 1,
      context,
    });
  });

  it("drops a separate-space thread and last-used project from Coding's launch", () => {
    const result = launch(null, {
      activeThread: ref("mac", "home-mac"),
      activeDraftThread: ref("vps", "home-vps"),
      defaultProjectRef: ref("vps", "home-vps"),
    });
    expect(result).toEqual({
      kind: "coding",
      groupCount: 2,
      openGroupCount: 1,
      context: {
        activeThread: undefined,
        activeDraftThread: null,
        // Coding has one open project, so it stands in for the last-used separate one.
        defaultProjectRef: ref("mac", "t3"),
      },
    });
  });
});

describe("resolveSpaceRestoreTarget", () => {
  const thread = { environmentId: "vps", threadId: "a" };
  const live =
    (spaceProject = ref("vps", "home-vps"), archivedAt: string | null = null) =>
    () => ({
      archivedAt,
      spaceProject,
    });
  const gone = () => null;
  const restore = (
    remembered: Parameters<typeof resolveSpaceRestoreTarget>[0]["remembered"],
    readThread: Parameters<typeof resolveSpaceRestoreTarget>[0]["readThread"],
    readDraft: (
      draftId: string,
    ) => (ReturnType<typeof ref> & { promotedTo?: typeof thread | null }) | null = () => null,
  ) =>
    resolveSpaceRestoreTarget({ membership, space: "homebase", remembered, readThread, readDraft });

  it("starts fresh with nothing remembered", () => {
    expect(restore(undefined, live())).toEqual({ kind: "new" });
  });

  it("returns to a remembered thread while it still belongs to the space", () => {
    const remembered = { kind: "thread", ...thread } as const;
    expect(restore(remembered, live())).toEqual({ kind: "thread", threadRef: thread });
    expect(restore(remembered, gone)).toEqual({ kind: "new" });
  });

  it("falls back from an archived thread or one whose project moved to another space", () => {
    const remembered = { kind: "thread", ...thread, projectId: "home-vps" } as const;
    expect(restore(remembered, live(ref("vps", "home-vps"), "2026-05-01T10:00:00.000Z"))).toEqual({
      kind: "new",
    });
    expect(restore(remembered, live(ref("vps", "yard")))).toEqual({ kind: "new" });
  });

  it("returns to an older settled thread whose shell left the client, by its project", () => {
    expect(restore({ kind: "thread", ...thread, projectId: "home-vps" }, gone)).toEqual({
      kind: "thread",
      threadRef: thread,
    });
    // Its project has since moved to Coding.
    expect(restore({ kind: "thread", ...thread, projectId: "yard" }, gone)).toEqual({
      kind: "new",
    });
  });

  it("follows a draft to the thread it became, and drops discarded drafts", () => {
    const remembered = { kind: "draft", draftId: "d" } as const;
    const draft = ref("vps", "home-vps");
    expect(restore(remembered, live(), () => draft)).toEqual({ kind: "draft", draftId: "d" });
    expect(restore(remembered, live(), () => ({ ...draft, promotedTo: thread }))).toEqual({
      kind: "thread",
      threadRef: thread,
    });
    // The promoted thread's shell is gone; the draft's project still places it.
    expect(restore(remembered, gone, () => ({ ...draft, promotedTo: thread }))).toEqual({
      kind: "thread",
      threadRef: thread,
    });
    expect(
      restore(remembered, live(ref("mac", "t3")), () => ({ ...draft, promotedTo: thread })),
    ).toEqual({ kind: "new" });
    expect(restore(remembered, live(), () => null)).toEqual({ kind: "new" });
  });

  it("starts fresh when the remembered draft's project now lives in another space", () => {
    const remembered = { kind: "draft", draftId: "d" } as const;
    expect(restore(remembered, live(), () => ref("mac", "t3"))).toEqual({ kind: "new" });
  });
});

describe("attention", () => {
  const signal = (overrides: Partial<SpaceAttentionSignal>): SpaceAttentionSignal => ({
    status: "idle",
    wokeAt: null,
    lastVisitedAt: null,
    settled: false,
    ...overrides,
  });

  it.each(["approval", "input", "request", "failed"])("lights for %s", (status) => {
    expect(spaceNeedsAttention([signal({ status })], null)).toBe(true);
  });

  it.each(["working", "completed", "idle"])("stays quiet for %s", (status) => {
    expect(spaceNeedsAttention([signal({ status })], null)).toBe(false);
  });

  it("lights for a woken snooze until the thread or the space is visited", () => {
    const woke = "2026-05-01T10:00:00.000Z";
    expect(spaceNeedsAttention([signal({ wokeAt: woke })], null)).toBe(true);
    expect(
      spaceNeedsAttention(
        [signal({ wokeAt: woke, lastVisitedAt: "2026-05-01T11:00:00.000Z" })],
        null,
      ),
    ).toBe(false);
    expect(spaceNeedsAttention([signal({ wokeAt: woke })], "2026-05-01T11:00:00.000Z")).toBe(false);
    expect(spaceNeedsAttention([signal({ wokeAt: woke, settled: true })], null)).toBe(false);
  });

  it("dots only inactive spaces, including Coding", () => {
    const threads = [
      { ...ref("mac", "t3"), status: "approval" },
      { ...ref("vps", "home-vps"), status: "failed" },
    ];
    const dots = (activeSpace: string | null) =>
      spacesNeedingAttention({
        membership,
        activeSpace,
        threads,
        signalOf: (thread) => signal({ status: thread.status }),
        visitedAt: {},
      });
    expect([...dots(null)]).toEqual(["homebase"]);
    expect([...dots("homebase")]).toEqual([null]);
    expect(
      spacesNeedingAttention({
        membership: resolveSpaceMembership(groups, {}),
        activeSpace: null,
        threads,
        signalOf: (thread) => signal({ status: thread.status }),
        visitedAt: {},
      }).size,
    ).toBe(0);
  });
});

describe("settlement defaults", () => {
  it("writes to connected writable machines once each and reports the rest", () => {
    const plan = planSettlementDefaults(
      [
        { environmentId: "mac", label: "Mac", connected: true, writable: true },
        { environmentId: "mac", label: "Mac", connected: true, writable: true },
        { environmentId: "vps", label: "VPS", connected: false, writable: true },
        { environmentId: "guest", label: "Guest", connected: true, writable: false },
      ],
      undefined,
    );
    expect(plan.writableEnvironmentIds).toEqual(["mac"]);
    expect(plan.unapplied).toEqual([
      { environmentId: "vps", label: "VPS", reason: "disconnected" },
      { environmentId: "guest", label: "Guest", reason: "unwritable" },
    ]);
  });

  it("adds failed writes to the skipped machines without repeating one", () => {
    expect(
      mergeUnappliedCheckouts(
        [{ environmentId: "vps", label: "VPS", reason: "disconnected" }],
        [
          { environmentId: "vps", label: "VPS" },
          { environmentId: "mac", label: "Mac" },
        ],
      ),
    ).toEqual([
      { environmentId: "vps", label: "VPS", reason: "disconnected" },
      { environmentId: "mac", label: "Mac", reason: "failed" },
    ]);
  });
});

describe("settlement retries", () => {
  const checkouts = (vpsConnected: boolean) => [
    { environmentId: "mac", label: "Mac", connected: true, writable: true },
    { environmentId: "vps", label: "VPS", connected: vpsConnected, writable: true },
    { environmentId: "pi", label: "Pi", connected: true, writable: true },
  ];

  it("keeps skipped and failed machines in the config, and retries only the rest", () => {
    // First enable: the VPS is offline and the Pi's write fails; only the Mac saves.
    const first = planSettlementDefaults(checkouts(false), on);
    expect(first.writableEnvironmentIds).toEqual(["mac", "pi"]);
    const afterFirst = recordSettlementOutcome(on, {
      appliedEnvironmentIds: ["mac"],
      unapplied: mergeUnappliedCheckouts(first.unapplied, [{ environmentId: "pi", label: "Pi" }]),
    });
    // The notice lives in the persisted config, so a later visit to Settings still shows it.
    expect(afterFirst.settlementUnapplied).toEqual([
      { environmentId: "vps", label: "VPS", reason: "disconnected" },
      { environmentId: "pi", label: "Pi", reason: "failed" },
    ]);
    expect(afterFirst.settlementAppliedEnvironmentIds).toEqual(["mac"]);

    // Off and on again, with the VPS back: the Mac, possibly edited since, is left alone.
    const again = enableSpaceConfig(disableSpaceConfig(afterFirst));
    const retry = planSettlementDefaults(checkouts(true), again);
    expect(retry).toEqual({ writableEnvironmentIds: ["vps", "pi"], unapplied: [] });
    const afterRetry = recordSettlementOutcome(again, {
      appliedEnvironmentIds: retry.writableEnvironmentIds,
      unapplied: retry.unapplied,
    });
    expect(afterRetry.settlementUnapplied).toEqual([]);
    expect(afterRetry.settlementAppliedEnvironmentIds).toEqual(["mac", "vps", "pi"]);
    expect(planSettlementDefaults(checkouts(true), afterRetry)).toEqual({
      writableEnvironmentIds: [],
      unapplied: [],
    });
  });

  it("records saves but no notice for a space turned off mid-write", () => {
    const off = disableSpaceConfig(on);
    const result = recordSettlementOutcome(off, {
      appliedEnvironmentIds: ["mac"],
      unapplied: [{ environmentId: "vps", label: "VPS", reason: "failed" }],
    });
    expect(result.settlementAppliedEnvironmentIds).toEqual(["mac"]);
    expect(result.settlementUnapplied).toEqual([]);
  });

  it("writes nothing more for a space an earlier build already settled", () => {
    expect(
      planSettlementDefaults(checkouts(true), { ...on, settlementDefaultsApplied: true }),
    ).toEqual({ writableEnvironmentIds: [], unapplied: [] });
  });
});

describe("a remembered thread confirmed missing", () => {
  const gone = { environmentId: "vps", threadId: "deleted" };
  const memory = {
    "space:homebase": { kind: "thread", ...gone, projectId: "home-vps" },
    "": { kind: "thread", environmentId: "mac", threadId: "kept" },
    "space:other": { kind: "draft", draftId: "d" },
  } as const;

  it("is forgotten by every space that remembered it", () => {
    const result = forgetRememberedThread(memory, gone);
    expect(result.spaces).toEqual(["homebase"]);
    expect(result.memory).toEqual({
      "": { kind: "thread", environmentId: "mac", threadId: "kept" },
      "space:other": { kind: "draft", draftId: "d" },
    });
    // Nothing held it: the same memory comes back.
    expect(forgetRememberedThread(result.memory, gone)).toEqual({
      memory: result.memory,
      spaces: [],
    });
  });

  it("falls back to a fresh draft in its separate space rather than home", () => {
    const { spaces } = forgetRememberedThread(memory, gone);
    const space = resolveMissingThreadSpace({
      membership,
      rememberedBy: spaces,
      selectedSpace: null,
    });
    expect(space).toBe("homebase");
    expect(
      resolveSpaceLaunch({ membership, space, groups, context: { defaultProjectRef: null } }),
    ).toEqual({ kind: "space", projectRef: ref("mac", "home-mac") });
    // Unremembered, the space on show decides; Coding or a removed space goes home.
    expect(
      resolveMissingThreadSpace({ membership, rememberedBy: [], selectedSpace: "homebase" }),
    ).toBe("homebase");
    expect(
      resolveMissingThreadSpace({ membership, rememberedBy: [null], selectedSpace: null }),
    ).toBeNull();
    expect(
      resolveMissingThreadSpace({ membership, rememberedBy: ["removed"], selectedSpace: null }),
    ).toBeNull();
  });
});

describe("resolveMissingThreadFallback", () => {
  it("opens the space draft on a foreground route even when the machine has no thread left", () => {
    expect(
      resolveMissingThreadFallback({ background: false, environmentHasAnyThreads: false }),
    ).toEqual({ launchesSpaceDraft: true, goesHome: false });
    expect(
      resolveMissingThreadFallback({ background: false, environmentHasAnyThreads: true }),
    ).toEqual({ launchesSpaceDraft: true, goesHome: true });
  });

  it("never navigates from a route shown in the background", () => {
    expect(
      resolveMissingThreadFallback({ background: true, environmentHasAnyThreads: true }),
    ).toEqual({ launchesSpaceDraft: false, goesHome: false });
  });
});
