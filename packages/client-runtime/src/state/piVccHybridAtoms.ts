import type { EnvironmentId } from "@t3tools/contracts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Settings → Providers Pi Hybrid VCC controls (fork/differences.md `pi-vcc-hybrid-settings`). */
export function createPiVccHybridEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E
  >,
) {
  const version = Atom.family((_environmentId: EnvironmentId) => Atom.make(0).pipe(Atom.keepAlive));
  const invalidate = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.update(version(environmentId), (value) => value + 1));

  return {
    piVccHybrid: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pi-vcc-hybrid:get",
      tag: WS_METHODS.piVccHybridGet,
      refreshTrigger: ({ environmentId }) => version(environmentId),
    }),
    updatePiVccHybrid: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pi-vcc-hybrid:update",
      tag: WS_METHODS.piVccHybridUpdate,
      onSuccess: invalidate,
    }),
    invalidatePiVccHybrid: invalidate,
  };
}
