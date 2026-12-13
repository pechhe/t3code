import type { ProviderInstanceId } from "@t3tools/contracts";
import { providerModelKey } from "../../../modelOrdering";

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
