import { describe, expect, it } from "vite-plus/test";

import { sanitizeSidebarSpacesState, useSidebarSpacesStore } from "./sidebarSpacesStore";

describe("sanitizeSidebarSpacesState", () => {
  it("starts empty from nothing or garbage", () => {
    const empty = { configs: {}, selectedSpace: null, memory: {}, visitedAt: {} };
    expect(sanitizeSidebarSpacesState(undefined)).toEqual(empty);
    expect(sanitizeSidebarSpacesState("nope")).toEqual(empty);
    expect(sanitizeSidebarSpacesState([])).toEqual(empty);
  });

  it("keeps well-formed entries and drops malformed ones", () => {
    expect(
      sanitizeSidebarSpacesState({
        configs: {
          homebase: {
            enabled: true,
            hideGitControls: false,
            settlementAppliedEnvironmentIds: ["mac", 4],
            settlementUnapplied: [
              { environmentId: "vps", label: "VPS", reason: "failed" },
              { environmentId: "pi", label: "Pi", reason: "unknown" },
            ],
          },
          legacy: { enabled: true, hideGitControls: true, settlementDefaultsApplied: true },
          fresh: { enabled: false, hideGitControls: true, settlementDefaultsApplied: false },
          broken: { enabled: "yes" },
        },
        selectedSpace: "homebase",
        memory: {
          "space:homebase": { kind: "draft", draftId: "d1" },
          "": { kind: "thread", environmentId: "mac", threadId: "t1", extra: 1 },
          "space:yard": { kind: "thread", environmentId: "vps", threadId: "t3", projectId: "p" },
          bad: { kind: "thread", threadId: "t2" },
        },
        visitedAt: { "space:homebase": "2026-05-01T10:00:00.000Z", bad: 3 },
      }),
    ).toEqual({
      configs: {
        homebase: {
          enabled: true,
          hideGitControls: false,
          settlementAppliedEnvironmentIds: ["mac"],
          settlementUnapplied: [{ environmentId: "vps", label: "VPS", reason: "failed" }],
        },
        legacy: {
          enabled: true,
          hideGitControls: true,
          settlementAppliedEnvironmentIds: [],
          settlementUnapplied: [],
          settlementDefaultsApplied: true,
        },
        fresh: {
          enabled: false,
          hideGitControls: true,
          settlementAppliedEnvironmentIds: [],
          settlementUnapplied: [],
        },
      },
      selectedSpace: "homebase",
      memory: {
        "space:homebase": { kind: "draft", draftId: "d1" },
        "": { kind: "thread", environmentId: "mac", threadId: "t1" },
        "space:yard": { kind: "thread", environmentId: "vps", threadId: "t3", projectId: "p" },
      },
      visitedAt: { "space:homebase": "2026-05-01T10:00:00.000Z" },
    });
  });

  it("reads a non-string selected space as Coding", () => {
    expect(sanitizeSidebarSpacesState({ selectedSpace: 4 }).selectedSpace).toBeNull();
  });
});

describe("settlement outcomes in the store", () => {
  it("keeps a pass's notice after Settings unmounts, and clears it when the space turns off", () => {
    const store = useSidebarSpacesStore;
    store.getState().setSpaceEnabled("homebase", true);
    // Recorded by the write's handler after its component has gone.
    store.getState().recordSettlementOutcome("homebase", {
      appliedEnvironmentIds: ["mac"],
      unapplied: [{ environmentId: "vps", label: "VPS", reason: "failed" }],
    });
    const persisted = sanitizeSidebarSpacesState(
      JSON.parse(JSON.stringify({ configs: store.getState().configs })),
    );
    expect(persisted.configs.homebase).toMatchObject({
      settlementAppliedEnvironmentIds: ["mac"],
      settlementUnapplied: [{ environmentId: "vps", label: "VPS", reason: "failed" }],
    });
    store.getState().setSpaceEnabled("homebase", false);
    expect(store.getState().configs.homebase).toMatchObject({
      settlementAppliedEnvironmentIds: ["mac"],
      settlementUnapplied: [],
    });
  });

  it("ignores an outcome for a project with no config", () => {
    const before = useSidebarSpacesStore.getState().configs;
    useSidebarSpacesStore.getState().recordSettlementOutcome("missing", {
      appliedEnvironmentIds: ["mac"],
      unapplied: [],
    });
    expect(useSidebarSpacesStore.getState().configs).toBe(before);
  });
});

describe("forgetting a missing thread in the store", () => {
  it("drops it from space memory so a tab switch never returns to it", () => {
    const store = useSidebarSpacesStore;
    store.getState().rememberRoute("homebase", {
      kind: "thread",
      environmentId: "vps",
      threadId: "deleted",
      projectId: "home-vps",
    });
    store.getState().rememberRoute(null, { kind: "draft", draftId: "coding-draft" });
    expect(
      store.getState().forgetRememberedThread({ environmentId: "vps", threadId: "deleted" }),
    ).toEqual(["homebase"]);
    expect(store.getState().memory["space:homebase"]).toBeUndefined();
    expect(store.getState().memory[""]).toEqual({ kind: "draft", draftId: "coding-draft" });
    expect(
      store.getState().forgetRememberedThread({ environmentId: "vps", threadId: "deleted" }),
    ).toEqual([]);
  });
});
