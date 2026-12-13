import { ProviderInstanceId } from "@t3tools/contracts";
import { pooledFavoriteModel } from "@t3tools/shared/accountPools";
import { describe, expect, it, vi } from "vite-plus/test";

import { providerModelKey } from "../../../modelOrdering";
import { modelPickerModelKey } from "../modelPickerKeys";
import { arrangeFavorites } from "./favoriteArrangement";

const provider = ProviderInstanceId.make("pi");
const favorite = (model: string) => ({ provider, model });
const row = (model: string) => modelPickerModelKey(provider, model);
const pool = "shared";
const poolRow = `pooled:${pool}`;

function arrange() {
  const moveFavoriteKey = vi.fn(async (_key: string, _targetKey: string) => {});
  const sorting = arrangeFavorites({
    favorites: [
      favorite("a"),
      favorite(pooledFavoriteModel(pool)),
      favorite("b"),
      favorite("c"),
      favorite("d"),
    ],
    pooled: { keys: ["pooled:unsaved", poolRow], groups: [{ key: pool, rowKeys: [poolRow] }] },
    models: ["d", "c", "b", "a"].map((slug) => ({ instanceId: provider, slug })),
    isLocked: false,
    moveFavoriteKey,
  });
  return { sorting, moveFavoriteKey };
}

// The picker reads only these fields; the test runs without a DOM.
const keyEvent = (key: string, altKey = true) => {
  const event = {
    key,
    altKey,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  };
  return event as typeof event & KeyboardEvent;
};

describe("arrangeFavorites", () => {
  it("lists unsaved pools first, then favourites in saved order, with the slider's boundary", () => {
    const { sorting } = arrange();
    expect(sorting.keys).toEqual([
      "pooled:unsaved",
      row("a"),
      poolRow,
      row("b"),
      row("c"),
      row("d"),
    ]);
    expect(sorting.composerBoundaryKey).toBe(row("b"));
  });

  it("moves the highlighted favourite with Alt+Arrow, across the slider's boundary", () => {
    const { sorting, moveFavoriteKey } = arrange();
    const event = keyEvent("ArrowDown");
    expect(sorting.onKeyDown(event, row("b"))).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(moveFavoriteKey).toHaveBeenCalledWith(
      providerModelKey(provider, "b"),
      providerModelKey(provider, "c"),
    );
  });

  it("moves a saved pool by its saved favourite", () => {
    const { sorting, moveFavoriteKey } = arrange();
    sorting.onMove(poolRow, row("c"));
    expect(moveFavoriteKey).toHaveBeenCalledWith(
      providerModelKey(provider, pooledFavoriteModel(pool)),
      providerModelKey(provider, "c"),
    );
  });

  it("holds the highlight at either end and beside a pool", () => {
    const { sorting, moveFavoriteKey } = arrange();
    for (const [key, highlighted] of [
      ["ArrowDown", row("d")],
      ["ArrowDown", row("a")],
      ["ArrowUp", row("b")],
    ] as const) {
      const event = keyEvent(key);
      expect(sorting.onKeyDown(event, highlighted)).toBe(true);
      expect(event.preventDefault).toHaveBeenCalled();
    }
    expect(moveFavoriteKey).not.toHaveBeenCalled();
  });

  it("leaves other keys to the list", () => {
    const { sorting } = arrange();
    expect(sorting.onKeyDown(keyEvent("ArrowDown", false), row("a"))).toBe(false);
  });
});
