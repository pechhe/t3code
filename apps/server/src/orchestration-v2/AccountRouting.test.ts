import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, type ServerProvider, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { provider } from "../agents/agentPolicy.testkit.ts";
import * as RoutingDecisions from "../agents/RoutingDecisions.ts";
import * as AccountRouting from "./AccountRouting.ts";
import { withCreationProvenance } from "./ThreadManagementService.ts";

const HOUR = 3_600_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const models = ["acct-a/claude-opus-5-5", "acct-b/claude-opus-5-5"];

it.effect(
  "mobile keeps the named Pi account, but an echo of an automatic pick stays automatic",
  () =>
    Effect.gen(function* () {
      const slug = "gemini-4-neon";
      const pi = provider("pi", "pi", [`antigravity/${slug}`, `antigravity-petch777/${slug}`]);
      const first = { instanceId: pi.instanceId, model: pi.models[0]!.slug };
      const pick = {
        instanceId: pi.instanceId,
        model: pi.models[1]!.slug,
        options: [{ id: "thinking", value: "high" }],
      };
      const routing = (current = first, pinned = false) =>
        AccountRouting.make({
          providerRegistry: Option.some({ getProviders: Effect.succeed([pi]) } as never),
          availability: Option.none(),
          serverSettings: {
            getSettings: Effect.succeed({ pooledModelKeys: [slug] }),
          } as never,
          getThreadShell: () => Effect.succeed({ modelSelection: { ...current, pinned } } as never),
        });
      const mobile = {
        commandId: CommandId.make("pick"),
        threadId: ThreadId.make("mobile"),
        createdBy: "user",
        creationSource: "mobile",
        modelSelection: pick,
      } as const;
      const launch = yield* routing().routeCommand({
        ...mobile,
        type: "thread.create",
        projectId: ProjectId.make("scratch"),
        title: "Neon",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      expect(launch).toMatchObject({ modelSelection: { ...pick, pinned: true } });
      for (const type of ["thread.model-selection.set", "provider.switch"] as const) {
        const command = {
          type,
          commandId: CommandId.make("change"),
          threadId: ThreadId.make("mobile"),
          modelSelection: pick,
        };
        const saved = yield* routing().routeCommand(
          withCreationProvenance(command, { createdBy: "user", creationSource: "mobile" }),
        );
        expect(saved).toMatchObject({ modelSelection: { ...pick, pinned: true } });
        const pooled = yield* routing().routeCommand(
          withCreationProvenance(command, { createdBy: "user", creationSource: "web" }),
        );
        expect(pooled).toMatchObject({ modelSelection: first });
      }
      const send = {
        ...mobile,
        type: "message.dispatch",
        messageId: MessageId.make("send"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      } as const;
      const changed = yield* routing().routeCommand(send);
      expect(changed).toMatchObject({ modelSelection: { ...pick, pinned: true } });
      const continued = yield* routing(pick, true).routeCommand(send);
      expect(continued).toMatchObject({ modelSelection: { ...pick, pinned: true } });
      const automatic = yield* routing(pick).routeCommand(send);
      expect(automatic).toMatchObject({ modelSelection: { model: pick.model } });
      expect(automatic).not.toMatchObject({ modelSelection: { pinned: true } });
    }),
);

it.effect("a turn's account choice records the alternatives with their resets", () =>
  Effect.gen(function* () {
    const store = yield* RoutingDecisions.RoutingDecisions;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const slot = (accountKey: string, usedPercent: number, resetMs: number) => ({
      accountKey,
      label: accountKey,
      usageLimits: {
        checkedAt: iso(nowMs),
        windows: [
          {
            id: "week",
            kind: "weekly" as const,
            label: "Week",
            usedPercent,
            resetsAt: iso(resetMs),
          },
        ],
      },
    });
    const pi: ServerProvider = {
      ...provider("pi", "pi-test", models),
      models: models.map((slug) => ({
        slug,
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: { optionDescriptors: [] },
      })),
      usageSlots: [slot("acct-a", 100, nowMs + HOUR), slot("acct-b", 40, nowMs + 2 * HOUR)],
    };
    const routing = AccountRouting.make({
      providerRegistry: Option.some({ getProviders: Effect.succeed([pi]) } as never),
      availability: Option.none(),
      decisions: Option.some(store),
      serverSettings: {
        getSettings: Effect.succeed({
          pooledModelKeys: ["claude-opus-5-5"],
          modelRouting: {
            "claude-opus-5-5": {
              primary: ["pi-test:acct-a", "pi-test:acct-b"],
              overflow: [],
              primaryOrder: "manual",
            },
          },
        }),
      } as never,
      getThreadShell: () => Effect.succeed(null),
    });
    const threadId = "thread-1" as ThreadId;
    const routed = yield* routing.routeCommand({
      type: "message.dispatch",
      threadId,
      commandId: "c1",
      modelSelection: { instanceId: "pi-test", model: models[0] },
    } as never);
    expect((routed as { modelSelection: { model: string } }).modelSelection.model).toBe(models[1]);
    const decision = yield* store.take(threadId);
    expect(decision?.kind).toBe("account-pool");
    expect(decision?.pinned).toBe(false);
    expect(decision?.chosen.account).toBe("pi-test:acct-b");
    expect(
      decision?.candidates.map(({ account, eligible, heldBackReason, resetsAt }) => ({
        account,
        eligible,
        heldBackReason,
        resetsAt,
      })),
    ).toEqual([
      {
        account: "pi-test:acct-a",
        eligible: false,
        heldBackReason: "exhausted",
        resetsAt: iso(nowMs + HOUR),
      },
      {
        account: "pi-test:acct-b",
        eligible: true,
        heldBackReason: undefined,
        resetsAt: iso(nowMs + 2 * HOUR),
      },
    ]);
  }).pipe(Effect.provide(RoutingDecisions.layer)),
);
