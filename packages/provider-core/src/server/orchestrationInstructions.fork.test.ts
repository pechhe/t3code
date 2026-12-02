import { assert, describe, it } from "@effect/vitest";

import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "./orchestrationInstructions.ts";

describe("T3 orchestration provider instructions", () => {
  it("distinguishes delegated subagents from ordinary top-level threads", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "choose by notes, effort, availability");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "not pool order");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "call `agent_roles`");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "multi-model roles require a choice");
    assert.match(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      /default to `delegate_task` subagents, including parallel work and whole Specs[^\n]+for another registered project/,
    );
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "Reserve `t3_thread_launch` for user-requested top-level threads or a Spec in a linked environment",
    );
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "cross-provider");
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "Send each later review round to the same reviewer",
    );
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "Do not use `t3_thread_send` on `childThreadId`",
    );
  });
});
