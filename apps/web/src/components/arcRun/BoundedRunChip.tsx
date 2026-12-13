import { type ArcRunState, forgeItemLabel } from "@t3tools/client-runtime/state/forge-work-items";
import type { OrchestrationV2ThreadAutonomousRun, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ArcRunStateDot } from "./ArcRunGlyphs";
import { EndRunButton } from "./EndRunButton";
import { RunDeadline } from "./RunDeadline";

/**
 * The header chip of a thread's bounded Spec or task run, apart from ∞ Persistent: the run keeps
 * its deadline, state and End control whether or not the thread is Persistent.
 */
export function BoundedRunChip(props: {
  threadRef: ScopedThreadRef;
  run: OrchestrationV2ThreadAutonomousRun;
  canOperate: boolean;
}) {
  const gt = useGT();
  const { run } = props;
  const state: ArcRunState = run.state === "active" ? "running" : run.state;
  const label = run.spec !== undefined ? forgeItemLabel(run.spec) : (run.label ?? gt`Task run`);
  const stateLabel =
    state === "running"
      ? gt({ context: "bounded run state" })`Running`
      : state === "paused"
        ? gt({ context: "bounded run state" })`Paused`
        : gt({ context: "bounded run state" })`Needs you`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            className="min-w-0 max-w-40 shrink [-webkit-app-region:no-drag]"
            aria-label={gt`Bounded run ${{ label }}, ${{ state: stateLabel }}`}
          />
        }
      >
        <span className="truncate">{label}</span>
        <ArcRunStateDot state={state} />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="sm" padding="compact">
        <div className="flex flex-col gap-2 text-sm">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              {run.kind === "spec" ? gt`Bounded Spec run` : gt`Bounded task run`}
            </p>
            <p className="mt-0.5 font-semibold leading-snug text-pretty">{run.label ?? label}</p>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ArcRunStateDot state={state} />
              {stateLabel}
            </p>
            <RunDeadline run={run} />
          </div>
          <div>
            <EndRunButton threadRef={props.threadRef} canOperate={props.canOperate} />
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
