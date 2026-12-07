import { describe, expect, it } from "vite-plus/test";

import {
  PI_VCC_HYBRID_THINKING_OPTIONS,
  SESSION_EFFORT_VALUE,
  filterVccHybridModelOptions,
  isValidVccHybridModelSlug,
  resolveVccHybridModelTriggerLabel,
  selectValueToThinking,
  thinkingToSelectValue,
} from "./PiVccHybridSection.logic";

describe("PiVccHybridSection logic", () => {
  it("maps null thinking to the session effort sentinel and back", () => {
    expect(thinkingToSelectValue(null)).toBe(SESSION_EFFORT_VALUE);
    expect(selectValueToThinking(SESSION_EFFORT_VALUE)).toBeNull();
  });

  it("round-trips every Hybrid VCC thinking level and ignores unknown values", () => {
    for (const option of PI_VCC_HYBRID_THINKING_OPTIONS) {
      if (option.value === SESSION_EFFORT_VALUE) continue;
      expect(thinkingToSelectValue(option.value)).toBe(option.value);
      expect(selectValueToThinking(option.value)).toBe(option.value);
    }
    expect(selectValueToThinking("invalid")).toBeUndefined();
  });

  it("shows Session model when unset, lets known Pi models format normally, and falls back to raw id when unlisted", () => {
    const options = [{ slug: "antigravity/gemini-4-hydrogen" }];
    expect(resolveVccHybridModelTriggerLabel(null, options, "Session model")).toBe("Session model");
    expect(
      resolveVccHybridModelTriggerLabel("antigravity/gemini-4-hydrogen", options, "Session model"),
    ).toBeUndefined();
    expect(
      resolveVccHybridModelTriggerLabel("openai-codex/gpt-6-luna", options, "Session model"),
    ).toBe("openai-codex/gpt-6-luna");
  });

  it("filters out Pi default and other non-provider/model slugs from picker options", () => {
    const filtered = filterVccHybridModelOptions([
      { slug: "default", name: "Pi default" },
      { slug: "custom-without-slash", name: "Bare model" },
      { slug: "openai-codex/gpt-6-luna", name: "GPT-6 Luna" },
      { slug: "antigravity/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ]);
    expect(filtered.map((o) => o.slug)).toEqual([
      "openai-codex/gpt-6-luna",
      "antigravity/gemini-4-hydrogen",
    ]);
    expect(isValidVccHybridModelSlug("default")).toBe(false);
    expect(isValidVccHybridModelSlug("antigravity/gemini-4-hydrogen")).toBe(true);
  });
});
