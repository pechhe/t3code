import { ProviderInstanceId } from "@t3tools/contracts";
import { pooledFavoriteModel } from "@t3tools/shared/accountPools";
import { expect, it } from "vite-plus/test";

import { collectFavoriteSlotRows, getComposerBoundaryKey } from "./favoriteSlotRows.logic";
import { modelPickerModelKey } from "../modelPickerKeys";

const provider = ProviderInstanceId.make("pi");
const favorite = (model: string) => ({ provider, model });
const modelRow = (model: string) => modelPickerModelKey(provider, model);

it("keeps an expanded pool together in one saved composer slot, skipping hidden favourites", () => {
  const poolKey = "shared-model";
  const accountRows = ["pooled:shared-model", "pooled-any:shared-model", "account-row"];
  const slots = collectFavoriteSlotRows(
    [
      favorite("first"),
      favorite("hidden"),
      favorite("second"),
      favorite(pooledFavoriteModel(poolKey)),
      favorite("overflow"),
    ],
    [{ key: poolKey, rowKeys: accountRows }],
    [modelRow("overflow"), modelRow("second"), modelRow("first")],
  );

  expect(slots).toEqual([
    [modelRow("first")],
    [modelRow("second")],
    accountRows,
    [modelRow("overflow")],
  ]);
  expect(getComposerBoundaryKey(slots, false)).toBe("account-row");
});

it("only shows the composer divider for unlocked lists with overflow", () => {
  const shown = [["first"], ["second"], ["third"]];
  expect(getComposerBoundaryKey(shown, false)).toBeNull();
  expect(getComposerBoundaryKey([...shown, ["overflow"]], true)).toBeNull();
});
