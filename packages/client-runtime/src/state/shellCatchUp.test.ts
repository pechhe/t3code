import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { Atom, AtomRegistry } from "effect/reactivity";

import { waitForShellCatchUp } from "./shellCatchUp.ts";

const at = (snapshotSequence: number) => ({ snapshotSequence }) as OrchestrationV2ShellSnapshot;

const setup = Effect.fn("TestShellCatchUp.setup")(function* (
  initial: OrchestrationV2ShellSnapshot | null,
  sequence: number,
) {
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const snapshot = Atom.make<OrchestrationV2ShellSnapshot | null>(initial).pipe(Atom.keepAlive);
  const disconnected = Atom.make(false).pipe(Atom.keepAlive);
  const historyInvalidated = Atom.make(false).pipe(Atom.keepAlive);
  const waiting = yield* Effect.forkChild(
    waitForShellCatchUp(registry, { snapshot, disconnected, historyInvalidated }, sequence),
    { startImmediately: true },
  );
  return { registry, snapshot, disconnected, historyInvalidated, waiting };
});

describe("waitForShellCatchUp", () => {
  it.effect("does not resolve before the shell reaches the accepted event", () =>
    Effect.gen(function* () {
      const h = yield* setup(at(4), 6);
      h.registry.set(h.snapshot, at(5));
      // Still short of the event: a drop now is lost, which an early resolve would have hidden.
      h.registry.set(h.disconnected, true);
      expect(yield* Fiber.join(h.waiting)).toBe("lost");
    }),
  );

  it.effect("resolves once the shell reaches or passes the accepted event", () =>
    Effect.gen(function* () {
      const h = yield* setup(at(4), 6);
      h.registry.set(h.snapshot, at(5));
      h.registry.set(h.snapshot, at(7));
      expect(yield* Fiber.join(h.waiting)).toBe("caught-up");
      expect((yield* setup(at(9), 9)).waiting.pollUnsafe()?._tag).toBe("Success");
    }),
  );

  it.effect("gives up when the shell's history is replaced before it catches up", () =>
    Effect.gen(function* () {
      const h = yield* setup(null, 3);
      h.registry.set(h.historyInvalidated, true);
      expect(yield* Fiber.join(h.waiting)).toBe("lost");
    }),
  );
});
