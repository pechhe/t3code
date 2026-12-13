/**
 * Peach row presentation: a row names its machine only when it runs somewhere other than the
 * primary environment or the sidebar's projects span environments, so a single-environment setup
 * doesn't repeat its machine on every row.
 */
export function rowShowsMachine(
  threadEnvironmentId: string,
  row: { readonly currentEnvironmentId: string | null; readonly showsEnvironmentMachines: boolean },
): boolean {
  return row.showsEnvironmentMachines || threadEnvironmentId !== row.currentEnvironmentId;
}
