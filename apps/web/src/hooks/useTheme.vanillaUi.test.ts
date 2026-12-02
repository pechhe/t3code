import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createStorage(overrides: Partial<Storage> = {}): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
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
    ...overrides,
  };
}

afterEach(() => {
  vi.doUnmock("react");
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("vanilla UI", () => {
  it("paints the stock palette in the saved appearance mode and restores the saved theme", async () => {
    vi.doMock("react", async (importOriginal) => ({
      ...(await importOriginal<typeof import("react")>()),
      useCallback: <A>(callback: A) => callback,
      useEffect: () => undefined,
      useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    }));
    const { THEME_APPEARANCE_MODE_STORAGE_KEY, THEME_HALVES_STORAGE_KEY } =
      await import("../themePalette");
    const localStorage = createStorage();
    localStorage.setItem("t3code:theme", "ocean");
    localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, "dark");
    localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify({ dark: "ember" }));
    vi.stubGlobal("window", {
      localStorage,
      location: { search: "", href: "http://localhost/" },
      matchMedia: () => ({ matches: false }),
    });

    const { refreshTheme, setActiveProjectTheme, setAppearanceMode, useTheme } =
      await import("./useTheme");
    const read = () => {
      const { theme, themeHalves, projectTheme, activeTheme, resolvedTheme } = useTheme();
      return { theme, themeHalves, projectTheme, activeTheme, resolvedTheme };
    };
    setActiveProjectTheme({ theme: "grove" });
    expect(read().activeTheme).toBe("grove");

    localStorage.setItem("t3code:vanilla-ui", "true");
    refreshTheme();
    expect(read()).toEqual({
      theme: "ocean",
      themeHalves: null,
      projectTheme: null,
      activeTheme: "system",
      resolvedTheme: "dark",
    });

    setAppearanceMode("light");
    expect(read().resolvedTheme).toBe("light");
    setAppearanceMode("dark");

    localStorage.removeItem("t3code:vanilla-ui");
    refreshTheme();
    expect(read()).toMatchObject({ activeTheme: "grove", projectTheme: { theme: "grove" } });
    expect(localStorage.getItem("t3code:theme")).toBe("ocean");
    expect(localStorage.getItem(THEME_HALVES_STORAGE_KEY)).toBe(JSON.stringify({ dark: "ember" }));
  });
});
