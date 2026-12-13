import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type { EnvironmentId, PooledModelKey } from "@t3tools/contracts";
import { GripVerticalIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  useEnvironmentModelPreferences,
  useUpdateEnvironmentModelPreferences,
} from "~/hooks/useSettings";
import type { ProviderModelItem } from "../../../modelOrdering";
import { ComboboxListVirtualized } from "../../ui/combobox";
import { modelPickerModelKey } from "../modelPickerKeys";
import { pooledKeyOfModelRow } from "../PooledModelEntries";
import { moveFavorite } from "./favoriteOrder.logic";
import {
  collectFavoriteSlotRows,
  getComposerBoundaryKey,
  getFavoriteRowMove,
} from "./favoriteSlotRows.logic";
import { ComposerBoundaryContext, SortableFavorite } from "./SortableFavoriteRow";

// The Favorites tab is the composer slider's order: a drag or Alt+Up/Down there writes the whole
// favourites list, and an "On the composer" divider marks where the slider's detents end.

type Favorites = ReturnType<typeof useEnvironmentModelPreferences>["favorites"];

/** Saved favourites, with a move shown at once until the saved list changes or the save fails. */
export function useArrangedFavorites(environmentId: EnvironmentId | null) {
  const { favorites: savedFavorites } = useEnvironmentModelPreferences(environmentId);
  const saveModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const [pendingFavoriteOrder, setPendingFavoriteOrder] = useState<{
    saved: Favorites;
    next: Favorites;
  } | null>(null);
  const favorites =
    pendingFavoriteOrder?.saved === savedFavorites ? pendingFavoriteOrder.next : savedFavorites;
  const moveFavoriteKey = async (key: string, targetKey: string) => {
    const next = moveFavorite(favorites, key, targetKey);
    if (!next) return;
    setPendingFavoriteOrder({ saved: savedFavorites, next });
    const result = await saveModelPreferences({ favorites: next });
    if (result?._tag !== "Success") setPendingFavoriteOrder(null);
  };
  return { favorites, moveFavoriteKey };
}

export { addComposerDividerUnits, sortByFavoriteOrder } from "./favoriteOrder.logic";

export interface FavoriteSorting {
  /** The Favorites tab's row keys, in the order the composer slider takes them. */
  readonly keys: string[];
  /** The last row on the composer slider, when more favourites follow it. */
  readonly composerBoundaryKey: string | null;
  readonly onMove: (rowKey: string, targetRowKey: string) => void;
  /** Alt+Up/Down moves the highlighted favourite. True when the key was the arranging shortcut. */
  readonly onKeyDown: (event: KeyboardEvent, highlightedKey: string | null) => boolean;
}

/**
 * Arranges the Favorites tab: pooled models listed but not saved lead, then each favourite at its
 * saved place (a pool's rows together), then anything else.
 */
export function arrangeFavorites(input: {
  readonly favorites: Favorites;
  readonly pooled: {
    readonly keys: ReadonlyArray<string>;
    readonly groups: ReadonlyArray<{ readonly key: PooledModelKey; readonly rowKeys: string[] }>;
  };
  readonly models: ReadonlyArray<ProviderModelItem>;
  readonly isLocked: boolean;
  readonly moveFavoriteKey: (key: string, targetKey: string) => Promise<void>;
}): FavoriteSorting {
  const modelByKey = new Map(
    input.models.map((model) => [modelPickerModelKey(model.instanceId, model.slug), model]),
  );
  const modelKeys = [...modelByKey.keys()];
  const slotRows = collectFavoriteSlotRows(input.favorites, input.pooled.groups, modelKeys);
  const placed = new Set(slotRows.flat());
  const leading = input.pooled.keys.filter((key) => !placed.has(key));
  const rest = modelKeys.filter((key) => !placed.has(key));
  const keys = [...leading, ...slotRows.flat(), ...rest];
  const onMove = (rowKey: string, targetRowKey: string) => {
    const move = getFavoriteRowMove(rowKey, targetRowKey, {
      favorites: input.favorites,
      filteredModelByKey: modelByKey,
      pooledKeyOfModelRow,
    });
    if (move !== null) void input.moveFavoriteKey(move.from, move.to);
  };
  const onKeyDown = (event: KeyboardEvent, highlightedKey: string | null) => {
    if (
      (event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
      !event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey
    ) {
      return false;
    }
    const index = highlightedKey ? keys.indexOf(highlightedKey) : -1;
    const targetKey = keys[index + (event.key === "ArrowUp" ? -1 : 1)];
    if (highlightedKey && index !== -1 && targetKey && modelByKey.has(targetKey)) {
      // The list still moves the highlight a step, so it follows the moved row.
      onMove(highlightedKey, targetKey);
    } else {
      // At either end, or next to a pool, the list would move the highlight off the row.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
    return true;
  };
  return {
    keys,
    composerBoundaryKey: getComposerBoundaryKey(slotRows, input.isLocked),
    onMove,
    onKeyDown,
  };
}

/** The picker's virtualized list, sortable while arranging favourites. */
export function SortableFavoriteListbox(props: {
  itemKeys: ReadonlyArray<string>;
  sorting: FavoriteSorting | undefined;
  children: ReactNode;
}) {
  const { sorting } = props;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  return (
    <ComboboxListVirtualized>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        onDragEnd={(event: DragEndEvent) => {
          if (event.over === null || event.active.id === event.over.id) return;
          sorting?.onMove(String(event.active.id), String(event.over.id));
        }}
      >
        <SortableContext
          items={sorting ? [...props.itemKeys] : []}
          strategy={verticalListSortingStrategy}
        >
          <ComposerBoundaryContext value={sorting?.composerBoundaryKey ?? null}>
            {props.children}
          </ComposerBoundaryContext>
        </SortableContext>
      </DndContext>
    </ComboboxListVirtualized>
  );
}

/** A grip over the logo, shown on hover, for a favourite row that drags. */
export const favoriteDragGrip = (
  <span
    aria-hidden="true"
    className="pointer-events-none absolute inset-y-0 left-0 hidden w-8 items-center justify-center group-hover:flex pointer-coarse:flex"
  >
    <GripVerticalIcon className="size-3.5 text-muted-foreground" />
  </span>
);

/** While arranging, a favourite's row drags; a pooled row drags only when its pool is saved. */
export function arrangedFavoriteRow(
  sorting: FavoriteSorting | undefined,
  rowKey: string,
  row: ReactNode,
  draggable = true,
) {
  if (sorting === undefined || !draggable) return row;
  return (
    <SortableFavorite key={rowKey} sortableId={rowKey}>
      {row}
    </SortableFavorite>
  );
}

export function arrangedPooledRow(
  sorting: FavoriteSorting | undefined,
  rowKey: string,
  row: ReactNode,
  isSavedPool: (key: PooledModelKey) => boolean,
) {
  const pooledKey = pooledKeyOfModelRow(rowKey);
  return arrangedFavoriteRow(
    sorting,
    rowKey,
    row,
    pooledKey !== undefined && isSavedPool(pooledKey),
  );
}
