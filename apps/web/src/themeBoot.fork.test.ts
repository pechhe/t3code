import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import forkBootScript from "../public/forkBootPalettes.js?raw";
import {
  getThemeColorsForMode,
  T3_CHAT_THEME,
  GROVE_THEME,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
} from "./themePalette";

const THEME_STORAGE_KEY = "t3code:theme";
const bootScript = (() => {
  const match = indexHtml.match(
    /<script src="\/forkBootPalettes\.js"><\/script>\s*<script>([\s\S]*?)<\/script>/,
  );
  if (!match?.[1])
    throw new Error("Could not find the fork script immediately before the boot script");
  return match[1];
})();

function runBootScript(options: {
  storage: Record<string, string>;
  prefersDark: boolean;
  skipForkScript?: boolean;
}) {
  const bootVariables: Record<string, string> = {};
  const fakeWindow = {
    localStorage: { getItem: (key: string) => options.storage[key] ?? null },
    matchMedia: () => ({ matches: options.prefersDark }),
  };
  const fakeDocument = {
    documentElement: {
      dataset: {},
      classList: { toggle: vi.fn() },
      style: {
        backgroundColor: "",
        setProperty: (key: string, value: string) => {
          bootVariables[key] = value;
        },
      },
    },
    querySelectorAll: () => [],
  };
  if (!options.skipForkScript) new Function("window", forkBootScript)(fakeWindow);
  new Function("window", "document", bootScript)(fakeWindow, fakeDocument);
  return { bootVariables, dataset: fakeDocument.documentElement.dataset };
}

describe("fork theme boot", () => {
  it("paints today's rotation theme, or a theme chosen for today", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15, 12));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const dateKey = "2026-06-15";
    const base = {
      [THEME_STORAGE_KEY]: "t3-chat",
      [THEME_APPEARANCE_MODE_STORAGE_KEY]: "dark",
      "t3code:theme-mode:v1": "rotation",
    };
    const splash = (storage: Record<string, string>) =>
      runBootScript({ storage, prefersDark: true }).bootVariables["--boot-background"];
    const groveDark = getThemeColorsForMode(GROVE_THEME, "dark")!.canvas;

    expect(
      splash({
        ...base,
        "t3code:theme-rotation:v1": JSON.stringify({ favourites: [GROVE_THEME.id] }),
      }),
    ).toBe(groveDark);
    expect(
      splash({
        ...base,
        "t3code:theme-rotation:v1": JSON.stringify({
          favourites: ["t3-chat"],
          override: { date: dateKey, theme: GROVE_THEME.id },
        }),
      }),
    ).toBe(groveDark);
    // Yesterday's override has lapsed; a rotation theme this device lacks leaves the user's own.
    expect(
      splash({
        ...base,
        "t3code:theme-rotation:v1": JSON.stringify({
          favourites: ["gone-theme"],
          override: { date: "2000-01-01", theme: GROVE_THEME.id },
        }),
      }),
    ).toBe(getThemeColorsForMode(T3_CHAT_THEME, "dark")!.canvas);
  });

  it("paints the stored upstream theme when the fork script is missing", () => {
    const boot = runBootScript({
      skipForkScript: true,
      prefersDark: true,
      storage: {
        [THEME_STORAGE_KEY]: "t3-chat",
        [THEME_APPEARANCE_MODE_STORAGE_KEY]: "dark",
        "t3code:theme-mode:v1": "rotation",
        "t3code:theme-rotation:v1": JSON.stringify({ favourites: [GROVE_THEME.id] }),
      },
    });

    expect(boot.dataset).toMatchObject({ themeId: T3_CHAT_THEME.id, themeSelected: "true" });
    expect(boot.bootVariables["--boot-background"]).toBe(
      getThemeColorsForMode(T3_CHAT_THEME, "dark")!.canvas,
    );
  });
});
