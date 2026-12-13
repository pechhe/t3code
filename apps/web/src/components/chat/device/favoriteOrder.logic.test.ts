import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerModelKey } from "../../../modelOrdering";
import { addComposerDividerUnits, moveFavorite, sortByFavoriteOrder } from "./favoriteOrder.logic";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const favorite = (provider: ProviderInstanceId, model: string) => ({ provider, model });
const keyOf = (item: { provider: ProviderInstanceId; model: string }) =>
  providerModelKey(item.provider, item.model);

describe("moveFavorite", () => {
  const favorites = [
    favorite(codex, "a"),
    favorite(claude, "b"),
    favorite(codex, "c"),
    favorite(claude, "d"),
  ];

  it("moves a favourite down into the target's place", () => {
    expect(
      moveFavorite(favorites, providerModelKey(codex, "a"), providerModelKey(codex, "c"))?.map(
        keyOf,
      ),
    ).toEqual(["claude:b", "codex:c", "codex:a", "claude:d"]);
  });

  it("moves a favourite up into the target's place", () => {
    expect(
      moveFavorite(favorites, providerModelKey(claude, "d"), providerModelKey(claude, "b"))?.map(
        keyOf,
      ),
    ).toEqual(["codex:a", "claude:d", "claude:b", "codex:c"]);
  });

  it("returns null when nothing moves", () => {
    expect(moveFavorite(favorites, "codex:a", "codex:a")).toBeNull();
    expect(moveFavorite(favorites, "codex:gone", "codex:a")).toBeNull();
  });
});

describe("sortByFavoriteOrder", () => {
  it("lists items in the favourites' order, unlisted ones after", () => {
    const items = [
      { instanceId: codex, slug: "a" },
      { instanceId: claude, slug: "b" },
      { instanceId: codex, slug: "c" },
    ];
    expect(
      sortByFavoriteOrder(items, [favorite(codex, "c"), favorite(codex, "a")]).map(
        (item) => item.slug,
      ),
    ).toEqual(["c", "a", "b"]);
  });
});

describe("addComposerDividerUnits", () => {
  const rows = (count: number) => count * 8 + (count - 1) * 0.5;
  const units = (favorites: number, isLocked = false) => {
    const unitsByTab = new Map([["favorites", rows(favorites)]]);
    addComposerDividerUnits(unitsByTab, { isLocked, rowUnits: 8, separatorUnits: 0.5 });
    return unitsByTab.get("favorites");
  };

  it("makes room for the divider once favourites outnumber the slider's detents", () => {
    expect(units(3)).toBe(rows(3));
    expect(units(4)).toBe(rows(4) + 6 - 0.5);
  });

  it("adds nothing while the picker is locked to one provider", () => {
    expect(units(4, true)).toBe(rows(4));
  });
});
