import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  v2ThreadId as THREAD_ID,
  v2ShellSnapshot as SNAPSHOT,
  v2ThreadShell,
} from "./orchestrationV2TestFixtures.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";

const ENVIRONMENT_ID = EnvironmentId.make("remote");

const makeHarness = Effect.fn("Persistent.makeHarness")(function* () {
  const sent = yield* Deferred.make<OrchestrationV2Command>();
  const reply = yield* Deferred.make<{ sequence: number }>();
  const session = yield* SubscriptionRef.make(
    Option.some({
      client: {
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Deferred.succeed(sent, command).pipe(Effect.andThen(Deferred.await(reply))),
      },
    } as unknown as RpcSession),
  );
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  });
  const supervisor = EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session,
    state,
  } as EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry["Service"]),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );
  const snapshot = Atom.make<OrchestrationV2ShellSnapshot | null>(SNAPSHOT);
  const status = Atom.make("live" as const);
  const history = Atom.make(undefined);
  const commands = createThreadEnvironmentAtoms(
    runtime,
    () => snapshot,
    () => status,
    () => history,
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.mount(commands.snapshotAtom(ENVIRONMENT_ID));
  registry.mount(commands.pendingSyncAtom(ENVIRONMENT_ID));
  return { registry, commands, snapshot, sent, reply };
});

describe("Persistent toggle", () => {
  it.effect.each([true, false])(
    "sends persistent %s and resolves once the shell shows the accepted event",
    (persistent) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const result = yield* Effect.forkChild(
          h.commands.setPersistent.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, persistent },
          }),
          { startImmediately: true },
        );
        expect(yield* Deferred.await(h.sent)).toMatchObject({
          type: "thread.arc-run",
          threadId: THREAD_ID,
          op: persistent ? "persistent-on" : "persistent-off",
        });
        yield* Deferred.succeed(h.reply, { sequence: 3 });
        h.registry.set(h.snapshot, {
          ...SNAPSHOT,
          snapshotSequence: 3,
          threads: [{ ...v2ThreadShell, ...(persistent ? { persistent: true } : {}) }],
        });
        expect(yield* Fiber.join(result)).toBe("caught-up");
      }),
  );
});
