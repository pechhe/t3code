import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveCompactionModelDisplayName } from "./compaction.logic";

describe("resolveCompactionModelDisplayName", () => {
  const haiku = {
    slug: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    isCustom: false,
    capabilities: null,
    contextWindowTokens: 200_000,
  };
  const input = {
    setting: {
      model: "claude-haiku-4-5",
      instanceId: ProviderInstanceId.make("claude"),
      onlyWhenCold: true,
    },
    conversationInstanceId: ProviderInstanceId.make("claude"),
    conversationModel: "claude-sonnet-5-5",
    models: [haiku],
    usages: [
      {
        usedTokens: 150_000,
        updatedAt: "2026-09-04T10:00:00.000Z",
        promptCacheExpiresAt: "2026-09-04T11:00:00.000Z",
      },
    ],
    usedTokens: 150_000,
    now: "2026-09-04T12:00:00.000Z",
  };

  it("names the cheaper model once the cache has expired", () => {
    expect(resolveCompactionModelDisplayName(input)).toBe("Haiku 4.5");
  });

  it("names nothing while the cache is warm, so the chip reads as before", () => {
    expect(resolveCompactionModelDisplayName({ ...input, now: "2026-09-04T10:30:00.000Z" })).toBe(
      null,
    );
  });

  it("names nothing when the chosen model's window is smaller than the thread", () => {
    expect(resolveCompactionModelDisplayName({ ...input, usedTokens: 300_000 })).toBe(null);
  });

  it("names another account's model whatever the thread's size", () => {
    expect(
      resolveCompactionModelDisplayName({
        ...input,
        setting: {
          model: "deepseek-v4.1-flash",
          instanceId: ProviderInstanceId.make("pi"),
          onlyWhenCold: true,
        },
        models: [{ ...haiku, slug: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
        usedTokens: 900_000,
      }),
    ).toBe("DeepSeek V4.1 Flash");
  });

  it("names the chore worker's model when none is set and the cache has expired", () => {
    const unset = { ...input, setting: { ...input.setting, model: "" } };
    const choreWorker = {
      selection: { instanceId: ProviderInstanceId.make("pi"), model: "gpt-5.5-mini" },
      models: [{ ...haiku, slug: "gpt-5.5-mini", name: "GPT 5.5 Mini" }],
    };
    expect(resolveCompactionModelDisplayName({ ...unset, choreWorker })).toBe("GPT 5.5 Mini");
    expect(
      resolveCompactionModelDisplayName({
        ...unset,
        choreWorker: { selection: null, models: [] },
      }),
    ).toBe(null);
    expect(
      resolveCompactionModelDisplayName({
        ...unset,
        choreWorker,
        now: "2026-09-04T10:30:00.000Z",
      }),
    ).toBe(null);
  });
});
