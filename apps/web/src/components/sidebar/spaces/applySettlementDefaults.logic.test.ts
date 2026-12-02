import { describe, expect, it } from "vite-plus/test";

import { applySettlementDefaults } from "./applySettlementDefaults";
import {
  enableSpaceConfig,
  recordSettlementOutcome,
  type SidebarSpaceConfig,
} from "./sidebarSpaces.logic";

const checkouts = [
  { environmentId: "mac", label: "Mac", connected: true, writable: true },
  { environmentId: "vps", label: "VPS", connected: false, writable: true },
];

function harness(projectKey: string) {
  let config: SidebarSpaceConfig = enableSpaceConfig(undefined);
  const writes: string[][] = [];
  const pending: Array<() => void> = [];
  const pass = () =>
    applySettlementDefaults({
      projectKey,
      checkouts,
      readConfig: () => config,
      write: (environmentIds) => {
        writes.push([...environmentIds]);
        return new Promise((resolve) => pending.push(() => resolve([])));
      },
      record: (outcome) => {
        config = recordSettlementOutcome(config, outcome);
      },
    });
  return { pass, writes, pending, config: () => config };
}

describe("applySettlementDefaults", () => {
  it("writes a machine once while an earlier pass's write is still pending", async () => {
    const { pass, writes, pending, config } = harness("homebase-race");
    const first = pass();
    // Off and on again, or a second Retry, before the first write settles.
    const second = pass();
    await second;
    expect(writes).toEqual([["mac"]]);
    // The skipped machine's notice survives the overlapping pass.
    expect(config().settlementUnapplied).toEqual([
      { environmentId: "vps", label: "VPS", reason: "disconnected" },
    ]);

    pending[0]!();
    await first;
    expect(config().settlementAppliedEnvironmentIds).toEqual(["mac"]);
    expect(config().settlementUnapplied).toEqual([
      { environmentId: "vps", label: "VPS", reason: "disconnected" },
    ]);
    // Settled and recorded, so a later pass writes nothing more to it.
    await pass();
    expect(writes).toEqual([["mac"]]);
  });

  it("frees a machine for retry once its failed write settles", async () => {
    let config: SidebarSpaceConfig = enableSpaceConfig(undefined);
    const writes: string[][] = [];
    const pass = (fail: boolean) =>
      applySettlementDefaults({
        projectKey: "homebase-retry",
        checkouts: [checkouts[0]!],
        readConfig: () => config,
        write: async (environmentIds) => {
          writes.push([...environmentIds]);
          if (fail) throw new Error("offline");
          return [];
        },
        record: (outcome) => {
          config = recordSettlementOutcome(config, outcome);
        },
      });
    await pass(true);
    expect(config.settlementUnapplied).toEqual([
      { environmentId: "mac", label: "Mac", reason: "failed" },
    ]);
    await pass(false);
    expect(writes).toEqual([["mac"], ["mac"]]);
    expect(config.settlementUnapplied).toEqual([]);
    expect(config.settlementAppliedEnvironmentIds).toEqual(["mac"]);
  });
});
