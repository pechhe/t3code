import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentPolicyManifest,
  type ServerProvider,
} from "@t3tools/contracts";

import { pooledFavoriteModel, pooledModels } from "./accountPools.ts";
import {
  allowedDelegationModelSlugs,
  resolveBindingDefaultEffort,
  resolveDefaultEffortForModel,
  resolveRoleModelEntries,
} from "./agentPolicyList.ts";

const makeProvider = (
  id: string,
  driver: string,
  models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly effortId?: string;
    readonly efforts?: ReadonlyArray<{ readonly id: string; readonly isDefault?: boolean }>;
  }>,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  displayName: id,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  slashCommands: [],
  skills: [],
  models: models.map((model) => ({
    slug: model.slug,
    name: model.name,
    isCustom: false,
    capabilities: {
      optionDescriptors:
        model.efforts === undefined
          ? []
          : [
              {
                id: model.effortId ?? "effort",
                label: "Effort",
                type: "select" as const,
                options: model.efforts.map((choice) => ({
                  id: choice.id,
                  label: choice.id,
                  ...(choice.isDefault ? { isDefault: true } : {}),
                })),
              },
            ],
    },
  })),
});

describe("agentPolicyList", () => {
  const claude = makeProvider("claudeAgent", "claudeAgent", [
    {
      slug: "claude-opus-4-7",
      name: "Claude Opus",
      effortId: "effort",
      efforts: [{ id: "low" }, { id: "medium", isDefault: true }, { id: "high" }],
    },
    {
      slug: "claude-fable",
      name: "Claude Fable",
      effortId: "effort",
      efforts: [{ id: "low" }, { id: "medium", isDefault: true }, { id: "high" }],
    },
  ]);
  const codex = makeProvider("codex", "codex", [
    {
      slug: "gpt-5-sol",
      name: "GPT-5 Sol",
      effortId: "reasoningEffort",
      efforts: [{ id: "low" }, { id: "medium", isDefault: true }, { id: "high" }, { id: "xhigh" }],
    },
  ]);
  const pi = makeProvider("pi", "pi", [
    {
      slug: "anthropic/claude-opus-4-7",
      name: "Claude Opus (Pi)",
      effortId: "thinking",
      efforts: [{ id: "low" }, { id: "medium", isDefault: true }, { id: "high" }],
    },
    {
      slug: "deepseek/deepseek-v4",
      name: "DeepSeek V4",
    },
  ]);

  const providers = [claude, codex, pi];
  const routing = {
    pooledModelKeys: ["claude-opus-4-7"],
    providerModelPreferences: {
      [claude.instanceId]: {
        hiddenModels: [],
        modelOrder: [],
        defaultOptions: {
          "claude-opus-4-7": [{ id: "effort", value: "high" }],
        },
      },
    },
  };
  const pools = pooledModels(providers, routing);
  const manifest: Pick<AgentPolicyManifest, "models"> = {
    models: {
      opus: {
        driverKind: ProviderDriverKind.make("claudeAgent"),
        model: "claude-opus-4-7",
        effortOption: "effort",
      },
      "opus-pi": {
        driverKind: ProviderDriverKind.make("pi"),
        model: "anthropic/claude-opus-4-7",
        effortOption: "thinking",
      },
      fable: {
        driverKind: ProviderDriverKind.make("claudeAgent"),
        model: "claude-fable",
        effortOption: "effort",
      },
      sol: {
        driverKind: ProviderDriverKind.make("codex"),
        model: "gpt-5-sol",
        effortOption: "reasoningEffort",
      },
    },
  };

  it("resolves user-saved default effort across pooled accounts and falls back to model default", () => {
    // Direct user preference on claudeAgent
    expect(
      resolveDefaultEffortForModel({
        provider: claude,
        model: claude.models[0]!,
        pool: pools[0],
        providerModelPreferences: routing.providerModelPreferences,
      }),
    ).toEqual({ effort: "high", source: "user-default" });

    // Pooled account without its own preference inherits from sibling account in the same pool
    expect(
      resolveDefaultEffortForModel({
        provider: pi,
        model: pi.models[0]!,
        pool: pools[0],
        providerModelPreferences: routing.providerModelPreferences,
      }),
    ).toEqual({ effort: "high", source: "user-default" });

    // Standalone model with no user preference uses model's isDefault option
    expect(
      resolveDefaultEffortForModel({
        provider: codex,
        model: codex.models[0]!,
        providerModelPreferences: routing.providerModelPreferences,
      }),
    ).toEqual({ effort: "medium", source: "model-default" });

    // Model with no effort option returns none
    expect(
      resolveDefaultEffortForModel({
        provider: pi,
        model: pi.models[1]!,
        providerModelPreferences: routing.providerModelPreferences,
      }),
    ).toEqual({ effort: undefined, source: "none" });

    // Binding-level helper returns user-default for pooled binding
    expect(
      resolveBindingDefaultEffort({
        binding: manifest.models["opus-pi"]!,
        providers,
        pools,
        routing,
      }),
    ).toEqual({ effort: "high", source: "user-default" });
  });

  it("expands favorite-sourced lists with exclusions, overrides, pool dedup, and unconfigured favorites", () => {
    const favorites = [
      { provider: claude.instanceId, model: pooledFavoriteModel("claude-opus-4-7") },
      // Duplicate favourite pointing to a member of the already-included pool is deduped
      { provider: claude.instanceId, model: "claude-opus-4-7" },
      // Excluded model is filtered out
      { provider: claude.instanceId, model: "claude-fable" },
      // Configured standalone model with an explicit override
      { provider: codex.instanceId, model: "gpt-5-sol" },
      // Unconfigured favourite (not in manifest.models) gets a synthetic entry
      { provider: pi.instanceId, model: "deepseek/deepseek-v4" },
    ];

    const resolved = resolveRoleModelEntries({
      list: {
        source: "favorites",
        exclude: ["fable"],
        overrides: [{ model: "sol", effort: "xhigh" }],
      },
      manifest,
      providers,
      routing,
      pools,
      favorites,
    });

    expect(
      resolved.map((entry) => ({
        alias: entry.alias,
        inManifest: entry.inManifest,
        model: entry.binding.model,
        effortOverride: entry.effortOverride,
        pooled: entry.pooledModel?.key,
      })),
    ).toEqual([
      {
        alias: "opus",
        inManifest: true,
        model: "claude-opus-4-7",
        effortOverride: undefined,
        pooled: "claude-opus-4-7",
      },
      {
        alias: "sol",
        inManifest: true,
        model: "gpt-5-sol",
        effortOverride: "xhigh",
        pooled: undefined,
      },
      {
        alias: "favorite:pi:deepseek/deepseek-v4",
        inManifest: false,
        model: "deepseek/deepseek-v4",
        effortOverride: undefined,
        pooled: undefined,
      },
    ]);

    // Excluding any alias of a pooled model excludes the entire pool
    const excludedPool = resolveRoleModelEntries({
      list: {
        source: "favorites",
        exclude: ["opus-pi"],
      },
      manifest,
      providers,
      routing,
      pools,
      favorites,
    });
    expect(excludedPool.some((entry) => entry.pooledModel?.key === "claude-opus-4-7")).toBe(false);
  });

  it("computes allowedDelegationModelSlugs strictly from live non-excluded favourites and custom lists", () => {
    const policyManifest: Pick<AgentPolicyManifest, "models" | "lists"> = {
      models: manifest.models,
      lists: {
        fav: {
          source: "favorites",
          exclude: ["fable"],
        },
      },
    };
    const favorites = [
      { provider: claude.instanceId, model: pooledFavoriteModel("claude-opus-4-7") },
      { provider: claude.instanceId, model: "claude-fable" },
      { provider: pi.instanceId, model: "deepseek/deepseek-v4" },
    ];

    const allowed = allowedDelegationModelSlugs({
      manifest: policyManifest,
      providers,
      routing,
      pools,
      favorites,
    });
    // Allowed pooled favourite covers both accounts' slugs
    expect(allowed.has("claude-opus-4-7")).toBe(true);
    expect(allowed.has("anthropic/claude-opus-4-7")).toBe(true);
    // Unconfigured favourite is allowed
    expect(allowed.has("deepseek/deepseek-v4")).toBe(true);
    // Excluded favourite is rejected
    expect(allowed.has("claude-fable")).toBe(false);
    // Non-favourite model (even though configured in manifest.models) is rejected
    expect(allowed.has("gpt-5-sol")).toBe(false);
    // Unknown model is rejected
    expect(allowed.has("unlisted-model")).toBe(false);

    // Without favourites, a favourites-only policy allows nothing
    const empty = allowedDelegationModelSlugs({
      manifest: policyManifest,
      providers,
      routing,
      pools,
      favorites: [],
    });
    expect(empty.size).toBe(0);
  });
});
