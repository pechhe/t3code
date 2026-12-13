import type { PooledModelKey } from "@t3tools/contracts";
import { pooledKeyOfFavorite } from "@t3tools/shared/accountPools";

import { providerModelKey, type ProviderModelItem } from "../../../modelOrdering";
import type { ModelFavoriteItem } from "./favoriteOrder.logic";
import { FAVORITE_SLOTS } from "./favoriteSlots.logic";
import { modelPickerModelKey } from "../modelPickerKeys";

// Arranging favourites, a pooled favourite sits at its saved place; each entry is the row keys
// of one favourite, in the order the composer slider takes them.
export function collectFavoriteSlotRows(
  favorites: ReadonlyArray<ModelFavoriteItem>,
  groups: ReadonlyArray<{ readonly key: PooledModelKey; readonly rowKeys: string[] }>,
  modelKeys: ReadonlyArray<string>,
): string[][] {
  const pooledRows = new Map(groups.map((group) => [group.key, group.rowKeys]));
  const shown = new Set(modelKeys);
  const slots: string[][] = [];
  for (const favorite of favorites) {
    const pooledKey = pooledKeyOfFavorite(favorite);
    const rowKeys =
      pooledKey === undefined
        ? [modelPickerModelKey(favorite.provider, favorite.model)].filter((key) => shown.has(key))
        : pooledRows.get(pooledKey);
    if (rowKeys !== undefined && rowKeys.length > 0) slots.push(rowKeys);
  }
  return slots;
}

type FavoriteRowLookup = {
  favorites: ReadonlyArray<ModelFavoriteItem>;
  filteredModelByKey: ReadonlyMap<string, ProviderModelItem>;
  pooledKeyOfModelRow: (rowKey: string) => PooledModelKey | undefined;
};

function favoriteKeyOfRow(
  rowKey: string,
  { favorites, filteredModelByKey, pooledKeyOfModelRow }: FavoriteRowLookup,
): string | undefined {
  const pooledKey = pooledKeyOfModelRow(rowKey);
  if (pooledKey !== undefined) {
    const saved = favorites.find((favorite) => pooledKeyOfFavorite(favorite) === pooledKey);
    return saved === undefined ? undefined : providerModelKey(saved.provider, saved.model);
  }
  const model = filteredModelByKey.get(rowKey);
  return model === undefined ? undefined : providerModelKey(model.instanceId, model.slug);
}

export function getFavoriteRowMove(
  rowKey: string,
  targetRowKey: string,
  lookup: FavoriteRowLookup,
) {
  const from = favoriteKeyOfRow(rowKey, lookup);
  const to = favoriteKeyOfRow(targetRowKey, lookup);
  return from !== undefined && to !== undefined ? { from, to } : null;
}

export function getComposerBoundaryKey(
  slotRows: ReadonlyArray<ReadonlyArray<string>> | null,
  isLocked: boolean,
) {
  return !isLocked && slotRows !== null && slotRows.length > FAVORITE_SLOTS
    ? (slotRows[FAVORITE_SLOTS - 1]!.at(-1) ?? null)
    : null;
}
