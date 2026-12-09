import { ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  markThreadUnread,
  markThreadVisited,
  parsePersistedState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  reorderProjects,
  setProjectTheme,
  setProjectThemeHalf,
  type UiState,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    projectThemeByKey: {},
    sidebarProjectScopeKeys: [],
    threadLastVisitedAtById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    newThreadEnvironmentId: null,
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores server timestamps without moving visit state backwards", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();
    const visited = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(visited.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
    expect(markThreadVisited(visited, threadId, "2026-02-25T12:30:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, threadId, "not-a-date")).toBe(visited);
  });

  it("marks a completed thread unread using the server completion timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:35:00.000Z",
      },
    });

    const next = markThreadUnread(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:29:59.999Z");
    expect(markThreadUnread(next, threadId, null)).toBe(next);
  });

  it("moves grouped project members together", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const currentOrder = [keyALocal, keyARemote, keyB, keyC];

    const next = reorderProjects(makeUiState(), currentOrder, [keyALocal, keyARemote], [keyC]);

    expect(next.projectOrder).toEqual([keyB, keyC, keyALocal, keyARemote]);
  });

  it("starts a project's first light or dark pick from the user's own theme", () => {
    const userChoice = { theme: "grove", dark: "t3-ocean" };
    const picked = setProjectThemeHalf(makeUiState(), "logical", "light", "ember", userChoice);
    expect(picked.projectThemeByKey.logical).toEqual({
      theme: "grove",
      light: "ember",
      dark: "t3-ocean",
    });

    // Later picks build on the project's own theme, not the user's.
    const cleared = setProjectThemeHalf(picked, "logical", "dark", null, { theme: "iris" });
    expect(cleared.projectThemeByKey.logical).toEqual({ theme: "grove", light: "ember" });
  });

  it("keeps the state when a project theme is set to an equal choice", () => {
    const themed = setProjectTheme(makeUiState(), "logical", { theme: "grove", dark: "ember" });
    expect(setProjectTheme(themed, "logical", { theme: "grove", dark: "ember" })).toBe(themed);
    expect(setProjectTheme(themed, "logical", null).projectThemeByKey).toEqual({});
  });
});

describe("parsePersistedState", () => {
  it("reads a bare project theme id as a theme with no light or dark picks", () => {
    const parsed = parsePersistedState({
      projectThemeByKey: {
        legacy: "ocean",
        mixed: { theme: "system", light: "t3-ocean", dark: 7 } as never,
        broken: { light: "t3-ocean" } as never,
      },
    });

    expect(parsed.projectThemeByKey).toEqual({
      legacy: { theme: "ocean" },
      mixed: { theme: "system", light: "t3-ocean" },
    });
  });

  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      projectThemeByKey: {},
      sidebarProjectScopeKeys: [],
      pullRequestMergeMethod: "merge",
      newThreadEnvironmentId: null,
    });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      projectThemeByKey: { logical: { theme: "ocean", dark: "grove" } },
      newThreadEnvironmentId: "peach-box",
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKey: null,
      sidebarProjectScopeKeys: [],
      projectThemeByKey: { logical: { theme: "ocean", dark: "grove" } },
      pullRequestMergeMethod: "merge",
      newThreadEnvironmentId: "peach-box",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });

  it("reads only a stored new-thread machine", () => {
    expect(
      parsePersistedState({ newThreadEnvironmentId: "peach-box" }).newThreadEnvironmentId,
    ).toBe("peach-box");
    expect(
      parsePersistedState({ newThreadEnvironmentId: 5 as unknown as string })
        .newThreadEnvironmentId,
    ).toBeNull();
    expect(parsePersistedState({ newThreadEnvironmentId: "" }).newThreadEnvironmentId).toBeNull();
  });
});
