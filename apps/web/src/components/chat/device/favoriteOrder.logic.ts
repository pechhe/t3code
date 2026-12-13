import type { ProviderInstanceId } from "@t3tools/contracts";
import { providerModelKey, type ProviderModelItem } from "../../../modelOrdering";
import { FAVORITE_SLOTS } from "./favoriteSlots.logic";

export interface ModelFavoriteItem {
  readonly provider: ProviderInstanceId;
  readonly model: string;
}

/**
 * Moves the favourite `key` to the place `targetKey` holds, shifting the ones between. The
 * favourites' order is the Favorites tab's and the composer's, so a drag or Alt+Arrow sets both.
 * Null when either key is not a favourite or nothing would move.
 */
export function moveFavorite<T extends ModelFavoriteItem>(
  favorites: ReadonlyArray<T>,
  key: string,
  targetKey: string,
): T[] | null {
  const keyOf = (favorite: T) => providerModelKey(favorite.provider, favorite.model);
  const from = favorites.findIndex((favorite) => keyOf(favorite) === key);
  const to = favorites.findIndex((favorite) => keyOf(favorite) === targetKey);
  if (from === -1 || to === -1 || from === to) return null;
  const next = [...favorites];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** Lists the Favorites tab in the user's order; items it does not name keep their place after. */
export function sortByFavoriteOrder<T extends ProviderModelItem>(
  items: ReadonlyArray<T>,
  favorites: ReadonlyArray<ModelFavoriteItem>,
): T[] {
  const rank = new Map(
    favorites.map((favorite, index) => [
      providerModelKey(favorite.provider, favorite.model),
      index,
    ]),
  );
  const rankOf = (item: T) =>
    rank.get(providerModelKey(item.instanceId, item.slug)) ?? Number.POSITIVE_INFINITY;
  return items.toSorted((left, right) => rankOf(left) - rankOf(right));
}

const COMPOSER_DIVIDER_UNITS = 6;

/** The Favorites tab grows by the "On the composer" divider when favourites outnumber its detents. */
export function addComposerDividerUnits(
  unitsByTab: Map<string, number>,
  input: { readonly isLocked: boolean; readonly rowUnits: number; readonly separatorUnits: number },
) {
  const units = unitsByTab.get("favorites");
  if (input.isLocked || units === undefined) return;
  const rows = Math.round((units + input.separatorUnits) / (input.rowUnits + input.separatorUnits));
  if (rows > FAVORITE_SLOTS) {
    unitsByTab.set("favorites", units + COMPOSER_DIVIDER_UNITS - input.separatorUnits);
  }
}
