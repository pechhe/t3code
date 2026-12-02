import type {
  AgentModelBinding,
  AgentModelList,
  AgentPolicyManifest,
  ProviderOptionDescriptor,
  ServerProvider,
  ServerProviderModel,
  ServerSettings,
} from "@t3tools/contracts";
import { isFavoriteModelList } from "@t3tools/contracts";

import {
  isReasoningDescriptor,
  pooledKeyOfFavorite,
  pooledModelOf,
  pooledModelOfBinding,
  pooledModels,
  type AccountRoutingSettings,
  type PooledModel,
} from "./accountPools.ts";

export interface DefaultEffortResolution {
  /** Effective reasoning choice id, or undefined when the model has no effort option or default. */
  readonly effort: string | undefined;
  readonly source: "user-default" | "model-default" | "none";
}

export interface ResolvedPolicyEntry {
  /** Manifest alias when configured, or synthetic `favorite:<key>` for an unconfigured favourite. */
  readonly alias: string;
  /** True when `alias` is a key in `manifest.models`. */
  readonly inManifest: boolean;
  readonly binding: AgentModelBinding;
  /** Explicit per-role effort override; undefined means use the model's default effort. */
  readonly effortOverride?: string;
  /** Matched routed model pool, when this entry runs as a pooled model. */
  readonly pooledModel?: PooledModel;
}

type SelectDescriptor = Extract<ProviderOptionDescriptor, { readonly type: "select" }>;

export const findReasoningDescriptor = (
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  preferredOptionId?: string | undefined,
): SelectDescriptor | undefined => {
  if (descriptors === undefined) return undefined;
  if (preferredOptionId !== undefined) {
    const exact = descriptors.find(
      (candidate): candidate is SelectDescriptor =>
        candidate.id === preferredOptionId && candidate.type === "select",
    );
    if (exact !== undefined) return exact;
  }
  return descriptors.find(
    (candidate): candidate is SelectDescriptor =>
      candidate.type === "select" && isReasoningDescriptor(candidate),
  );
};

const savedEffortForAccount = (
  preferences: ServerSettings["providerModelPreferences"] | undefined,
  instanceId: ServerProvider["instanceId"],
  modelSlug: string,
  descriptorId: string,
): string | undefined => {
  const defaults = preferences?.[instanceId]?.defaultOptions?.[modelSlug];
  if (!defaults || defaults.length === 0) return undefined;
  const match = defaults.find((option) => option.id === descriptorId);
  return typeof match?.value === "string" ? match.value : undefined;
};

/**
 * Resolves a model's default effort when a role leaves effort un-overridden: first the user's
 * saved default for this account/model, then any saved default on another account in the same
 * routed pool (when valid on this account), then the model's own `isDefault` choice.
 */
export const resolveDefaultEffortForModel = (input: {
  readonly provider: Pick<ServerProvider, "instanceId" | "driver">;
  readonly model: Pick<ServerProviderModel, "slug" | "capabilities">;
  readonly pool?: PooledModel | undefined;
  readonly preferredOptionId?: string | undefined;
  readonly providerModelPreferences?: ServerSettings["providerModelPreferences"] | undefined;
}): DefaultEffortResolution => {
  const descriptor = findReasoningDescriptor(
    input.model.capabilities?.optionDescriptors,
    input.preferredOptionId,
  );
  if (descriptor === undefined) return { effort: undefined, source: "none" };
  const validChoice = (value: string | undefined): string | undefined =>
    value !== undefined && descriptor.options.some((choice) => choice.id === value)
      ? value
      : undefined;

  const direct = validChoice(
    savedEffortForAccount(
      input.providerModelPreferences,
      input.provider.instanceId,
      input.model.slug,
      descriptor.id,
    ),
  );
  if (direct !== undefined) return { effort: direct, source: "user-default" };

  if (input.pool !== undefined && input.providerModelPreferences !== undefined) {
    const ordered = [
      ...input.pool.accounts.filter((account) => account.tier !== "off"),
      ...input.pool.accounts.filter((account) => account.tier === "off"),
    ];
    for (const account of ordered) {
      if (
        account.provider.instanceId === input.provider.instanceId &&
        account.model === input.model.slug
      )
        continue;
      const otherModel = account.provider.models.find(
        (candidate) => candidate.slug === account.model,
      );
      const otherDescriptor = findReasoningDescriptor(otherModel?.capabilities?.optionDescriptors);
      if (otherDescriptor === undefined) continue;
      const pooledDefault = validChoice(
        savedEffortForAccount(
          input.providerModelPreferences,
          account.provider.instanceId,
          account.model,
          otherDescriptor.id,
        ),
      );
      if (pooledDefault !== undefined) return { effort: pooledDefault, source: "user-default" };
    }
  }

  const builtin = descriptor.options.find((choice) => choice.isDefault)?.id;
  if (builtin !== undefined) return { effort: builtin, source: "model-default" };
  return { effort: undefined, source: "none" };
};

/**
 * Resolves the default effort for a policy binding against the live provider catalog and routing
 * preferences, used by Settings and `agent_roles` to show the effort an un-overridden entry runs.
 */
export const resolveBindingDefaultEffort = (input: {
  readonly binding: Pick<AgentModelBinding, "driverKind" | "model" | "effortOption">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly pools: ReadonlyArray<PooledModel>;
  readonly routing?:
    | Pick<AccountRoutingSettings, "modelLinks" | "providerModelPreferences">
    | undefined;
}): DefaultEffortResolution => {
  const pool = pooledModelOfBinding(input.pools, input.routing ?? {}, input.binding);
  if (pool !== undefined) {
    const ordered = [
      ...pool.accounts.filter((account) => account.tier !== "off"),
      ...pool.accounts.filter((account) => account.tier === "off"),
    ];
    for (const account of ordered) {
      const model = account.provider.models.find((candidate) => candidate.slug === account.model);
      if (model === undefined) continue;
      const resolved = resolveDefaultEffortForModel({
        provider: account.provider,
        model,
        pool,
        preferredOptionId: input.binding.effortOption,
        providerModelPreferences: input.routing?.providerModelPreferences,
      });
      if (resolved.effort !== undefined) return resolved;
    }
    return { effort: undefined, source: "none" };
  }
  for (const provider of input.providers) {
    if (provider.driver !== input.binding.driverKind) continue;
    const model = provider.models.find((candidate) => candidate.slug === input.binding.model);
    if (model === undefined) continue;
    return resolveDefaultEffortForModel({
      provider,
      model,
      preferredOptionId: input.binding.effortOption,
      providerModelPreferences: input.routing?.providerModelPreferences,
    });
  }
  return { effort: undefined, source: "none" };
};

/**
 * Expands a role's list into the effective ordered model entries. Custom lists return their
 * configured aliases; `source: "favorites"` lists expand live favourites in order, skipping any
 * excluded model and attaching configured per-model effort overrides.
 */
export const resolveRoleModelEntries = (input: {
  readonly list: AgentModelList | undefined;
  readonly manifest: Pick<AgentPolicyManifest, "models">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly routing?: AccountRoutingSettings | undefined;
  readonly pools?: ReadonlyArray<PooledModel> | undefined;
  readonly favorites?: ServerSettings["favorites"] | undefined;
}): ReadonlyArray<ResolvedPolicyEntry> => {
  const { list, manifest, providers } = input;
  if (list === undefined) return [];
  const routing = input.routing ?? {};
  const pools = input.pools ?? pooledModels(providers, routing);

  if (!isFavoriteModelList(list)) {
    return list.flatMap((entry) => {
      const binding = manifest.models[entry.model];
      if (binding === undefined) return [];
      const pooledModel = pooledModelOfBinding(pools, routing, binding);
      return [
        {
          alias: entry.model,
          inManifest: true,
          binding,
          ...(entry.effort === undefined ? {} : { effortOverride: entry.effort }),
          ...(pooledModel === undefined ? {} : { pooledModel }),
        },
      ];
    });
  }

  const excluded = new Set(list.exclude ?? []);
  const overrides = new Map<string, string>();
  for (const entry of list.overrides ?? []) {
    if (entry.effort !== undefined) overrides.set(entry.model, entry.effort);
  }
  const modelEntries = Object.entries(manifest.models);
  const aliasesForPool = (pool: PooledModel) =>
    modelEntries
      .filter(([, binding]) => pooledModelOfBinding(pools, routing, binding)?.key === pool.key)
      .map(([alias]) => alias);
  const aliasesForStandalone = (driverKind: ServerProvider["driver"], slug: string) =>
    modelEntries
      .filter(
        ([, binding]) =>
          binding.driverKind === driverKind &&
          binding.model === slug &&
          pooledModelOfBinding(pools, routing, binding) === undefined,
      )
      .map(([alias]) => alias);

  const seen = new Set<string>();
  const resolved: Array<ResolvedPolicyEntry> = [];

  const pushPool = (pool: PooledModel) => {
    const canonical = `pool:${pool.key}`;
    if (seen.has(canonical)) return;
    seen.add(canonical);
    const matching = aliasesForPool(pool);
    if (matching.some((alias) => excluded.has(alias))) return;
    const primaryAlias = matching.find((alias) => overrides.has(alias)) ?? matching[0];
    if (primaryAlias !== undefined) {
      const effortOverride = matching
        .map((alias) => overrides.get(alias))
        .find((v) => v !== undefined);
      resolved.push({
        alias: primaryAlias,
        inManifest: true,
        binding: manifest.models[primaryAlias]!,
        ...(effortOverride === undefined ? {} : { effortOverride }),
        pooledModel: pool,
      });
      return;
    }
    const rep = pool.accounts.find((account) => account.tier !== "off") ?? pool.accounts[0];
    if (rep === undefined) return;
    const repModel = rep.provider.models.find((candidate) => candidate.slug === rep.model);
    const reasoning = findReasoningDescriptor(repModel?.capabilities?.optionDescriptors);
    resolved.push({
      alias: `favorite:${pool.key}`,
      inManifest: false,
      binding: {
        driverKind: rep.provider.driver,
        model: rep.model,
        ...(reasoning === undefined ? {} : { effortOption: reasoning.id }),
      },
      pooledModel: pool,
    });
  };

  for (const favorite of input.favorites ?? []) {
    const pooledKey = pooledKeyOfFavorite(favorite);
    if (pooledKey !== undefined) {
      const pool = pools.find(
        (candidate) =>
          candidate.key === pooledKey || candidate.linked?.includes(pooledKey) === true,
      );
      if (pool !== undefined) pushPool(pool);
      continue;
    }
    const provider = providers.find((candidate) => candidate.instanceId === favorite.provider);
    if (provider === undefined) continue;
    const providerModel = provider.models.find((candidate) => candidate.slug === favorite.model);
    if (providerModel === undefined) continue;
    const coveringPool = pooledModelOf(pools, {
      instanceId: provider.instanceId,
      model: providerModel.slug,
    });
    if (coveringPool !== undefined) {
      pushPool(coveringPool);
      continue;
    }
    const canonical = `model:${provider.driver}\0${providerModel.slug}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const matching = aliasesForStandalone(provider.driver, providerModel.slug);
    if (matching.some((alias) => excluded.has(alias))) continue;
    const primaryAlias = matching.find((alias) => overrides.has(alias)) ?? matching[0];
    if (primaryAlias !== undefined) {
      const effortOverride = matching
        .map((alias) => overrides.get(alias))
        .find((v) => v !== undefined);
      resolved.push({
        alias: primaryAlias,
        inManifest: true,
        binding: manifest.models[primaryAlias]!,
        ...(effortOverride === undefined ? {} : { effortOverride }),
      });
      continue;
    }
    const reasoning = findReasoningDescriptor(providerModel.capabilities?.optionDescriptors);
    resolved.push({
      alias: `favorite:${provider.driver}:${providerModel.slug}`,
      inManifest: false,
      binding: {
        driverKind: provider.driver,
        model: providerModel.slug,
        ...(reasoning === undefined ? {} : { effortOption: reasoning.id }),
      },
    });
  }

  return resolved;
};

/**
 * Model slugs permitted by at least one list in the policy manifest. Custom lists permit their
 * configured models (and any pooled accounts serving them); `source: "favorites"` lists permit
 * only the live non-excluded favourites returned by `resolveRoleModelEntries`.
 */
export const allowedDelegationModelSlugs = (input: {
  readonly manifest: Pick<AgentPolicyManifest, "models" | "lists">;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly routing?: AccountRoutingSettings | undefined;
  readonly pools?: ReadonlyArray<PooledModel> | undefined;
  readonly favorites?: ServerSettings["favorites"] | undefined;
}): ReadonlySet<string> => {
  const providers = input.providers ?? [];
  const routing = input.routing ?? {};
  const pools = input.pools ?? pooledModels(providers, routing);
  const allowed = new Set<string>();
  for (const list of Object.values(input.manifest.lists)) {
    for (const entry of resolveRoleModelEntries({
      list,
      manifest: input.manifest,
      providers,
      routing,
      pools,
      favorites: input.favorites,
    })) {
      allowed.add(entry.binding.model);
      if (entry.pooledModel !== undefined) {
        for (const account of entry.pooledModel.accounts) allowed.add(account.model);
      }
    }
  }
  return allowed;
};
