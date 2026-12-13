import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

export interface ShellCatchUpSources {
  readonly snapshot: Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly disconnected: Atom.Atom<boolean>;
  readonly historyInvalidated: Atom.Atom<boolean>;
}

/**
 * Waits until the shell shows the event a command was accepted at, so a control that reads the
 * shell is current once its command resolves. `lost` when the connection drops or the shell's
 * history is replaced first: the shell is then whatever it next reads, never a guess.
 */
export function waitForShellCatchUp(
  registry: AtomRegistry.AtomRegistry,
  sources: ShellCatchUpSources,
  sequence: number,
): Effect.Effect<"caught-up" | "lost"> {
  return Effect.callback((resume) => {
    let unsubscribes: ReadonlyArray<() => void> = [];
    let done = false;
    const release = () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      unsubscribes = [];
    };
    const check = () => {
      if (done) return;
      const snapshot = registry.get(sources.snapshot);
      const outcome =
        snapshot !== null && snapshot.snapshotSequence >= sequence
          ? "caught-up"
          : registry.get(sources.disconnected) || registry.get(sources.historyInvalidated)
            ? "lost"
            : null;
      if (outcome === null) return;
      done = true;
      release();
      resume(Effect.succeed(outcome));
    };
    unsubscribes = [
      registry.subscribe(sources.snapshot, check),
      registry.subscribe(sources.disconnected, check),
      registry.subscribe(sources.historyInvalidated, check),
    ];
    check();
    return Effect.sync(release);
  });
}
