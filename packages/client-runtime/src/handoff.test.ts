import {
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  handoffCrossesAccounts,
  resolveModelSwitchChange,
  resolvePendingHandoff,
  type HandoffTimelineRun,
} from "./handoff.ts";

const from = ProviderInstanceId.make("codex_personal");
const to = ProviderInstanceId.make("claudeAgent");
const run = (
  id: string,
  ordinal: number,
  instanceId: ProviderInstanceId,
  model: string,
): HandoffTimelineRun => ({
  id: RunId.make(id),
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model },
});

const projection = {
  thread: { modelSelection: { instanceId: from, model: "source" } },
  runs: [
    {
      ...run("source", 1, from, "source"),
      status: "completed",
      contextHandoffId: null,
      startedAt: "2026-10-11T00:00:00Z",
    },
  ],
  visibleTurnItems: [{ item: { type: "user_message" } }],
} as unknown as OrchestrationV2ThreadProjection;

describe("pending context handoff", () => {
  it("appears on selection, updates the destination, and disappears on returning", () => {
    expect(resolvePendingHandoff(projection, { instanceId: to, model: "first" }, [], [])).toEqual({
      from: [{ instanceId: from, model: "source" }],
      to: { instanceId: to, model: "first" },
    });
    expect(
      resolvePendingHandoff(projection, { instanceId: to, model: "second" }, [], [])?.to.model,
    ).toBe("second");
    expect(
      resolvePendingHandoff(projection, { instanceId: from, model: "source" }, [], []),
    ).toBeNull();
    expect(
      resolvePendingHandoff(projection, { instanceId: from, model: "other" }, [], []),
    ).toBeNull();
  });

  it("is none for a fresh session until its run starts", () => {
    const selection = { instanceId: to, model: "first" };
    // Armed by /clear, before the send.
    expect(resolvePendingHandoff(projection, selection, [], [], true)).toBeNull();
    const fresh = {
      ...run("fresh", 2, to, "first"),
      status: "starting",
      contextHandoffId: null,
      startedAt: null,
      freshContext: true,
    };
    const sent = {
      ...projection,
      runs: [...projection.runs, fresh],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(sent, selection, [], [])).toBeNull();
    // Cancelled before it started, it sent nothing, so the old conversation is still handed off.
    const cancelled = {
      ...projection,
      runs: [...projection.runs, { ...fresh, status: "cancelled" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(cancelled, selection, [], [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // A scheduled task's fresh run leaves the thread's conversation to hand off.
    const scheduled = {
      ...projection,
      runs: sent.runs,
      visibleTurnItems: [
        ...projection.visibleTurnItems,
        { item: { type: "user_message", runId: fresh.id, scheduledTaskId: "task" } },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(scheduled, selection, [], [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // Once it starts, a switch away from it hands its conversation off as usual.
    const started = {
      ...projection,
      runs: [...projection.runs, { ...fresh, startedAt: "2026-10-11T00:01:00Z" }],
    } as unknown as typeof projection;
    expect(
      resolvePendingHandoff(started, { instanceId: from, model: "source" }, [], [])?.from,
    ).toEqual([{ instanceId: to, model: "first" }]);
  });
  describe("with a model several accounts serve", () => {
    const yardsmith = ProviderInstanceId.make("claude_yardsmith");
    const hello = ProviderInstanceId.make("claude_hello");
    const account = (instanceId: ProviderInstanceId) =>
      ({
        instanceId,
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        continuation: { groupKey: `claude:home:${instanceId}` },
        models: [{ slug: "opus", name: "Opus" }],
      }) as unknown as ServerProvider;
    const onYardsmith = {
      ...projection,
      thread: { modelSelection: { instanceId: yardsmith, model: "opus" } },
      runs: [{ ...run("source", 1, yardsmith, "opus"), startedAt: "2026-10-11T00:00:00Z" }],
    } as unknown as OrchestrationV2ThreadProjection;
    const providers = () => [account(yardsmith), account(hello)];

    it("stays quiet when the model alone keeps the thread on its account", () => {
      expect(
        resolvePendingHandoff(onYardsmith, { instanceId: hello, model: "opus" }, providers(), [
          "opus",
        ]),
      ).toBeNull();
    });

    it("names the account a pinned choice moves the thread to", () => {
      expect(
        resolvePendingHandoff(
          onYardsmith,
          { instanceId: hello, model: "opus", pinned: true },
          providers(),
          ["opus"],
        ),
      ).toEqual({
        from: [{ instanceId: yardsmith, model: "opus" }],
        to: { instanceId: hello, model: "opus", pinned: true },
      });
    });

    it("labels accounts only when a handoff stays with the same provider", () => {
      const endpoints = {
        from: [{ instanceId: yardsmith }],
        to: { instanceId: hello, model: undefined },
      };
      expect(handoffCrossesAccounts(endpoints, providers())).toBe(true);
      expect(
        handoffCrossesAccounts(
          { ...endpoints, to: { instanceId: from, model: undefined } },
          providers(),
        ),
      ).toBe(false);
    });
  });
});

describe("model switch change", () => {
  const selection = (model: string, options?: Record<string, string>) => ({
    instanceId: from,
    model,
    ...(options === undefined
      ? {}
      : { options: Object.entries(options).map(([id, value]) => ({ id, value })) }),
  });
  const providers = [
    {
      instanceId: from,
      models: ["gpt", "mini"].map((slug) => ({
        slug,
        capabilities: {
          optionDescriptors: [
            { id: "serviceTier", type: "select", options: [{ id: "fast", label: "Fast" }] },
            {
              id: "thought_level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      })),
    },
  ] as unknown as ServerProvider[];

  it("shows only what changed, reading an unset effort as the default", () => {
    expect(
      resolveModelSwitchChange(
        { from: selection("gpt"), to: selection("gpt", { thought_level: "high" }) },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Medium", to: "High" } });
    expect(
      resolveModelSwitchChange({ from: selection("gpt"), to: selection("mini") }, providers),
    ).toEqual({ modelChanged: true, effort: null });
  });

  it("labels the default variant sentinel when the catalog lacks the model", () => {
    expect(
      resolveModelSwitchChange(
        {
          from: selection("retired", { variant: "t3:default" }),
          to: selection("retired", { variant: "high" }),
        },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Default", to: "high" } });
  });
});
