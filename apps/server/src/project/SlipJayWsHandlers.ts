import type { WsCoreRpcGroup } from "../wsRpcAreas.ts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import type * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as WorkspaceAttachments from "../orchestration-v2/WorkspaceAttachments.ts";
import * as SlipJayLandings from "./SlipJayLandings.ts";
import * as SlipJayReleases from "./SlipJayReleases.ts";
import * as SlipJaySettings from "./SlipJaySettings.ts";

export const makeSlipJayWsHandlers = Effect.fnUntraced(function* ({
  gitWorkflow,
  refreshGitStatus,
  workspaceAttachments,
}: {
  readonly gitWorkflow: GitWorkflowService.GitWorkflowService["Service"];
  readonly refreshGitStatus: (cwd: string) => Effect.Effect<void>;
  readonly workspaceAttachments: WorkspaceAttachments.WorkspaceAttachments["Service"];
}) {
  const slipJayLandings = yield* SlipJayLandings.SlipJayLandings;
  const slipJayReleases = yield* SlipJayReleases.SlipJayReleases;
  const slipJaySettings = yield* SlipJaySettings.SlipJaySettings;
  return {
    [WS_METHODS.vcsSlipJayLandingLog]: (input) => gitWorkflow.readSlipJayLandingLog(input),
    [WS_METHODS.vcsSlipJayLandingDetail]: (input) => gitWorkflow.readSlipJayLandingDetail(input),
    [WS_METHODS.vcsSlipJayLand]: (input) =>
      gitWorkflow.landSlipJay(input).pipe(
        Effect.tap(() => refreshGitStatus(input.cwd)),
        // A landed workspace SlipJay removed no longer holds its thread's attachment.
        Effect.tap(() => workspaceAttachments.markReleasedAt(input.cwd)),
      ),
    [WS_METHODS.vcsSlipJayCancel]: (input) => slipJayLandings.cancel(input),
    [WS_METHODS.vcsSlipJayPromote]: (input) => slipJayReleases.promote(input).pipe(Effect.as({})),
    [WS_METHODS.vcsSlipJayDismissPromotion]: (input) =>
      slipJayReleases.dismiss(input).pipe(Effect.as({})),
    [WS_METHODS.subscribeSlipJayPromotions]: (_input) => slipJayReleases.promotions,
    [WS_METHODS.vcsSlipJayProjectSettings]: (input) => slipJaySettings.project(input),
    [WS_METHODS.vcsSlipJaySetPolicy]: (input) => slipJaySettings.setPolicy(input),
    [WS_METHODS.vcsSlipJaySetSpareLimit]: (input) => slipJaySettings.setSpareLimit(input),
    [WS_METHODS.vcsSlipJayMachineSettings]: (_input) => slipJaySettings.machine,
    [WS_METHODS.vcsSlipJaySetRunner]: (input) => slipJaySettings.setRunner(input),
    [WS_METHODS.vcsSlipJayRunnerControl]: (input) => slipJaySettings.controlRunner(input),
    [WS_METHODS.subscribeSlipJayRunner]: (_input) => slipJayLandings.runner,
  } satisfies Partial<RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof WsCoreRpcGroup>>>;
});
