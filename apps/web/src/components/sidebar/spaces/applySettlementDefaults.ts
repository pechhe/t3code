import {
  mergeUnappliedCheckouts,
  planSettlementDefaults,
  type SettlementCheckout,
  type SidebarSpaceConfig,
  type UnappliedCheckout,
} from "./sidebarSpaces.logic";

// Machines whose settlement write is pending, by project key and environment. Toggling the space
// off and on, or a second Retry, would otherwise queue a second write before the first records.
const pendingWrites = new Set<string>();

const pendingKey = (projectKey: string, environmentId: string) =>
  JSON.stringify([projectKey, environmentId]);

/**
 * One settlement pass (fork: `sidebar-separate-spaces`): writes the defaults to machines not yet
 * written nor already being written, and records each outcome only once its write settles.
 */
export async function applySettlementDefaults(input: {
  readonly projectKey: string;
  readonly checkouts: readonly SettlementCheckout[];
  readonly readConfig: () => SidebarSpaceConfig | undefined;
  /** Writes to the given machines and names those that failed, or undefined if none saved. */
  readonly write: (
    environmentIds: readonly string[],
  ) => Promise<readonly { readonly environmentId: string; readonly label: string }[] | undefined>;
  readonly record: (outcome: {
    readonly appliedEnvironmentIds: readonly string[];
    readonly unapplied: readonly UnappliedCheckout[];
  }) => void;
}): Promise<void> {
  const { projectKey } = input;
  const plan = planSettlementDefaults(
    input.checkouts.filter(
      (checkout) => !pendingWrites.has(pendingKey(projectKey, checkout.environmentId)),
    ),
    input.readConfig(),
  );
  if (plan.writableEnvironmentIds.length === 0 && plan.unapplied.length === 0) return;
  const reserved = plan.writableEnvironmentIds.map((id) => pendingKey(projectKey, id));
  for (const key of reserved) pendingWrites.add(key);
  try {
    input.record({ appliedEnvironmentIds: [], unapplied: plan.unapplied });
    if (plan.writableEnvironmentIds.length === 0) return;
    const labelOf = new Map(input.checkouts.map((checkout) => [checkout.environmentId, checkout]));
    // A write that throws, or a plan refused outright, saved nowhere.
    const failed =
      (await input.write(plan.writableEnvironmentIds).catch(() => undefined)) ??
      plan.writableEnvironmentIds.map((environmentId) => ({
        environmentId,
        label: labelOf.get(environmentId)?.label ?? environmentId,
      }));
    const failedIds = new Set(failed.map((checkout) => checkout.environmentId));
    input.record({
      appliedEnvironmentIds: plan.writableEnvironmentIds.filter((id) => !failedIds.has(id)),
      unapplied: mergeUnappliedCheckouts([], failed),
    });
  } finally {
    for (const key of reserved) pendingWrites.delete(key);
  }
}
