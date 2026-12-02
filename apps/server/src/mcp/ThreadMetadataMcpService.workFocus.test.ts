import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, ThreadMetadataMcpUpdateInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as ThreadMetadataMcp from "./ThreadMetadataMcpService.ts";
import { pickThreadUpdate } from "./toolkits/threadUpdate/handlers.ts";

it.effect("t3_thread_update routes set_focus and sets or clears the selected thread's note", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:work-focus");
    const shell = liveThreadShell(threadId);
    const updates: Array<string | null | undefined> = [];
    const management = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === threadId ? shell : null),
      dispatch: (command) =>
        Effect.sync(() => {
          assert(command.type === "thread.metadata.update");
          assert.equal(command.threadId, threadId);
          updates.push(command.workFocus);
          return { sequence: updates.length, storedEvents: [] };
        }),
    });
    const layer = ThreadMetadataMcp.layer.pipe(
      Layer.provide(
        Layer.mergeAll(management, NodeCrypto.layer, Layer.mock(ForgeWorkItems.ForgeWorkItems)({})),
      ),
    );
    const decode = Schema.decodeUnknownEffect(ThreadMetadataMcpUpdateInput);
    yield* Effect.gen(function* () {
      const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      for (const args of [{ focus: "Editing parser" }, { focus: null }, {}]) {
        const routed = yield* pickThreadUpdate({ action: "set_focus", threadId, ...args });
        const result = yield* service.update(
          {
            environmentId: EnvironmentId.make("env:focus"),
            client: undefined,
            thread: undefined,
            requestNamespace: "focus-test",
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          yield* decode(routed.params),
        );
        assert.equal(result.action, "set_focus");
      }
    }).pipe(Effect.provide(layer));
    assert.deepEqual(updates, ["Editing parser", null, null]);
  }),
);
