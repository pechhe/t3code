import { describe, expect, it } from "vite-plus/test";
import {
  DELEGATION_STANCE_OPTIONS,
  resolveDraftStance,
  resolveServerThreadStance,
  shouldClearPendingStance,
  stepDelegationStance,
  touchDraftStance,
} from "./stance.logic";

describe("stance.logic", () => {
  it("follows the selected model while untouched, then holds the owner's manual choice across model changes", () => {
    expect(
      resolveDraftStance({
        manualChoice: null,
        modelResolved: { stance: "orchestrate", source: "model" },
      }),
    ).toBe("orchestrate");

    expect(
      resolveDraftStance({
        manualChoice: null,
        modelResolved: { stance: "implement", source: "model" },
      }),
    ).toBe("implement");

    expect(
      resolveDraftStance({
        manualChoice: null,
        modelResolved: null,
      }),
    ).toBe("auto");

    const manual = touchDraftStance("orchestrate");
    expect(manual).toEqual({ stance: "orchestrate", chosenBy: "owner" });

    expect(
      resolveDraftStance({
        manualChoice: manual,
        modelResolved: { stance: "implement", source: "model" },
      }),
    ).toBe("orchestrate");
  });

  it("shows an optimistic pick on a server thread until the server reconciles it", () => {
    const pending = { threadKey: "env-1:thread-1", stance: "orchestrate" as const };

    expect(
      resolveServerThreadStance({
        pending,
        threadKey: "env-1:thread-1",
        serverResolved: { stance: "implement", source: "role" },
        serverChoice: undefined,
      }),
    ).toBe("orchestrate");

    expect(
      resolveServerThreadStance({
        pending,
        threadKey: "env-1:thread-2",
        serverResolved: { stance: "implement", source: "model" },
        serverChoice: undefined,
      }),
    ).toBe("implement");

    expect(
      shouldClearPendingStance({
        pending,
        threadKey: "env-1:thread-1",
        serverChoice: { stance: "implement", chosenBy: "parent" },
      }),
    ).toBe(false);

    expect(
      shouldClearPendingStance({
        pending,
        threadKey: "env-1:thread-1",
        serverChoice: { stance: "orchestrate", chosenBy: "owner" },
      }),
    ).toBe(true);

    expect(
      shouldClearPendingStance({
        pending,
        threadKey: "env-1:thread-2",
        serverChoice: undefined,
      }),
    ).toBe(true);
  });

  it("reconciles a pending auto pick", () => {
    const pending = { threadKey: "env-1:thread-1", stance: "auto" as const };
    expect(
      resolveServerThreadStance({
        pending,
        threadKey: "env-1:thread-1",
        serverResolved: undefined,
        serverChoice: undefined,
      }),
    ).toBe("auto");
    expect(
      resolveServerThreadStance({
        pending: null,
        threadKey: "env-1:thread-1",
        serverResolved: undefined,
        serverChoice: undefined,
      }),
    ).toBe("auto");
    expect(
      shouldClearPendingStance({
        pending,
        threadKey: "env-1:thread-1",
        serverChoice: { stance: "auto", chosenBy: "owner" },
      }),
    ).toBe(true);
  });

  it.each(["auto", "implement"] as const)(
    "shows an agent promotion and an owner override to %s",
    (stance) => {
      const threadKey = "env-1:thread-1";
      const promoted = { stance: "orchestrate", chosenBy: "agent" } as const;
      const staleAuto = { stance: "auto", source: "fallback" } as const;
      const stalePromotion = { stance: "orchestrate", source: "agent" } as const;
      const pending = { threadKey, stance };
      const owner = touchDraftStance(stance);

      expect(
        resolveServerThreadStance({
          threadKey,
          pending: null,
          serverChoice: promoted,
          serverResolved: staleAuto,
        }),
      ).toBe("orchestrate");
      expect(
        resolveServerThreadStance({
          threadKey,
          pending,
          serverChoice: promoted,
          serverResolved: stalePromotion,
        }),
      ).toBe(stance);
      expect(shouldClearPendingStance({ threadKey, pending, serverChoice: promoted })).toBe(false);
      expect(shouldClearPendingStance({ threadKey, pending, serverChoice: owner })).toBe(true);
      expect(
        resolveServerThreadStance({
          threadKey,
          pending: null,
          serverChoice: owner,
          serverResolved: stalePromotion,
        }),
      ).toBe(stance);
    },
  );

  it("steps through Orchestrate, Auto and Implement", () => {
    expect(DELEGATION_STANCE_OPTIONS.map((option) => option.label)).toEqual([
      "Orchestrate",
      "Auto",
      "Implement",
    ]);
    expect(stepDelegationStance("orchestrate", 1)).toBe("auto");
    expect(stepDelegationStance("auto", 1)).toBe("implement");
    expect(stepDelegationStance("implement", 1)).toBe("orchestrate");
    expect(stepDelegationStance("orchestrate", -1)).toBe("implement");
    expect(stepDelegationStance("implement", -1)).toBe("auto");
    expect(stepDelegationStance("auto", -1)).toBe("orchestrate");
  });
});
