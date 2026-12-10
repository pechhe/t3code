import type { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { latestActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import type * as ReleaseApprovals from "../releases/ReleaseApprovals.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";
import type { OrchestratorMcpServiceShape } from "./OrchestratorMcpService.ts";

interface Dependencies {
  readonly releaseApprovals: ReleaseApprovals.ReleaseApprovals["Service"];
  readonly failure: (
    code: OrchestratorMcpFailure["code"],
    message: string,
  ) => OrchestratorMcpFailure;
  readonly loadThreadCaller: (
    scope: McpInvocationScope,
    operation: string,
  ) => Effect.Effect<
    { readonly scope: McpThreadInvocationScope; readonly parent: ProjectionRecords<"runs"> },
    OrchestratorMcpFailure
  >;
}

export const make = ({
  releaseApprovals,
  failure,
  loadThreadCaller,
}: Dependencies): OrchestratorMcpServiceShape["requestReleaseApproval"] =>
  Effect.fn("OrchestratorMcpService.requestReleaseApproval")(function* (scope, input) {
    const { scope: threadScope, parent } = yield* loadThreadCaller(
      scope,
      "request_release_approval",
    );
    const run = latestActiveRun(parent);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== threadScope.thread.providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "Asking for a release approval requires an active run owned by this MCP provider session.",
      );
    }
    return yield* releaseApprovals
      .request(
        { threadId: threadScope.thread.threadId, runId: run.id, nodeId: run.rootNodeId },
        input,
      )
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Could not request the release approval: ${error.message}`,
          ),
        ),
      );
  });
