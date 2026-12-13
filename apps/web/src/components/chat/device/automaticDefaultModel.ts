import type { ModelSelection, ProjectId, ServerProvider } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  pickAccount,
  pooledKeyOfFavorite,
  pooledModels,
  rankAccounts,
  selectionOnAccount,
} from "@t3tools/shared/accountPools";
import {
  getAppModelOptionsForInstance,
  resolveModelPickerSelectedModel,
} from "../../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../../providerInstances";

/**
 * The composer's first slot: the first favourite whose provider this project can still run and
 * which still supplies that model. It is what a new thread starts on, so it deliberately skips a
 * favourite the slider still shows as a detent under a provider that cannot run here.
 */
export function resolveFirstFavoriteModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: UnifiedSettings,
  projectId: ProjectId | null,
): ModelSelection | null {
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const runnable = (instanceId: string) =>
    entries.some((entry) => entry.instanceId === instanceId && entry.enabled && entry.isAvailable);
  for (const favorite of settings.favorites) {
    const pooledKey = pooledKeyOfFavorite(favorite);
    if (pooledKey !== undefined) {
      // A pooled favourite starts where the model's route would, among accounts here; the server
      // routes the turn itself, so one held back still names the model rather than skipping it.
      const pool = pooledModels(providers, settings).find((model) => model.key === pooledKey);
      const here =
        pool === undefined
          ? undefined
          : {
              ...pool,
              accounts: pool.accounts.filter((entry) => runnable(entry.provider.instanceId)),
            };
      const context = { blocks: [], nowMs: Date.now() };
      const pick = here === undefined ? undefined : pickAccount(here, context);
      const first =
        pick?.type === "account"
          ? pick.target
          : (pick?.coolingDown ??
            (here === undefined ? undefined : rankAccounts(here, context)[0]?.entry));
      if (first !== undefined) return selectionOnAccount(first, undefined);
      continue;
    }
    const entry = entries.find((candidate) => candidate.instanceId === favorite.provider);
    if (!entry?.enabled || !entry.isAvailable) continue;
    const option = resolveModelPickerSelectedModel({
      driverKind: entry.driverKind,
      model: favorite.model,
      options: getAppModelOptionsForInstance(settings, entry, null),
    });
    if (option !== undefined) return { instanceId: entry.instanceId, model: option.slug };
  }
  return null;
}

/** Where a new thread starts: the composer's first slot, else the first provider's own default. */
export function resolveAutomaticDefaultModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: UnifiedSettings,
  projectId: ProjectId | null,
): ModelSelection | null {
  return (
    resolveFirstFavoriteModelSelection(providers, settings, projectId) ??
    resolveProjectDefaultProviderModelSelection(providers, settings, projectId)
  );
}
