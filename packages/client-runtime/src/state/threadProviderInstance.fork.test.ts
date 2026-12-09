import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";
import { resolveThreadProviderInstance } from "./threadProviderInstance.ts";

describe("resolveThreadProviderInstance", () => {
  it("resolves a thread on an instance id that joining a shared setup renamed", () => {
    const providers = [
      {
        instanceId: ProviderInstanceId.make("claudeAgent_claude_ys"),
        formerInstanceIds: [ProviderInstanceId.make("claudeAgent_pool1")],
        driver: "claudeAgent",
        enabled: true,
        displayName: "Claude YS",
      },
    ] as unknown as ReadonlyArray<ThreadListProvider>;
    const thread = {
      environmentId: EnvironmentId.make("environment-a"),
      id: ThreadId.make("thread-1"),
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent_pool1"), model: "opus" },
      runtime: null,
    } as unknown as EnvironmentThreadShell;

    expect(resolveThreadProviderInstance(providers, thread)).toMatchObject({
      driverKind: "claudeAgent",
      displayName: "Claude YS",
    });
  });
});
