import type { EnvironmentTheme } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const publishedThemes = vi.hoisted(() => ({
  atom: null as unknown as import("effect/reactivity").Atom.Writable<ReadonlyArray<EnvironmentTheme> | null>,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  publishedThemes.atom = Atom.make<ReadonlyArray<EnvironmentTheme> | null>([]);
  return { themeServerEnvironmentThemesAtom: publishedThemes.atom } as never;
});
const refreshTheme = vi.hoisted(() => vi.fn());
vi.mock(import("./useTheme"), () => ({ refreshTheme }) as never);

import { appAtomRegistry } from "../rpc/atomRegistry";
import { applyThemePalette, getThemeDefinition, publishedThemeDefinitions } from "../themePalette";

const NIGHTFALL_THEME = {
  id: "nightfall",
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
} as const;

afterEach(() => {
  appAtomRegistry.set(publishedThemes.atom, []);
});

describe("environment themes", () => {
  it("keeps seeds, partial palettes, and usable alternate appearances", () => {
    const theme = { name: "Shared", appearance: "dark" } as const;
    const definitions = publishedThemeDefinitions([
      NIGHTFALL_THEME,
      {
        ...theme,
        id: "partial",
        colors: { canvas: "not-a-color", text: "#ffffff", futureRole: "#ffffff" },
      },
      {
        ...theme,
        id: "light-variant",
        colors: { canvas: "not-a-color" },
        variants: { light: { canvas: "#eff1f5" } },
      },
    ]);

    expect(definitions.map((definition) => definition.id)).toEqual([
      "nightfall",
      "partial",
      "light-variant",
    ]);
  });

  it("paints a published theme's device colours and clears them for a theme without", () => {
    const style = new Map<string, string>();
    vi.stubGlobal("document", {
      documentElement: {
        classList: { toggle: vi.fn() },
        dataset: {},
        style: {
          setProperty: (name: string, value: string) => style.set(name, value),
          removeProperty: (name: string) => style.delete(name),
        },
      },
    });
    try {
      appAtomRegistry.set(publishedThemes.atom, [
        {
          ...NIGHTFALL_THEME,
          device: { metal: "#360202", screen: "#1e1515", engraveActive: "#907aa9" },
        },
        { ...NIGHTFALL_THEME, id: "plain" },
      ]);

      applyThemePalette("nightfall");
      expect(style.get("--theme-metal-dye")).toBe("#360202");
      expect(style.get("--theme-metal-tint-amount")).toBe("35%");
      expect(style.get("--theme-device-screen")).toBe("#1e1515");
      expect(style.get("--theme-engrave-active")).toBe("#907aa9");
      expect(style.has("--theme-device-screen-text")).toBe(false);

      applyThemePalette("plain");
      expect(style.has("--theme-metal-dye")).toBe(false);
      expect(style.has("--theme-metal-tint-amount")).toBe(false);
      expect(style.has("--theme-device-screen")).toBe(false);
      expect(style.has("--theme-engrave-active")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Routes without the old root sync component (/connect, prompt-link landings) never saw them.
  it("resolves published themes without a React subscriber mounted", () => {
    appAtomRegistry.set(publishedThemes.atom, [NIGHTFALL_THEME]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall");

    appAtomRegistry.set(publishedThemes.atom, [{ ...NIGHTFALL_THEME, name: "Nightfall 2" }]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall 2");
  });
});
