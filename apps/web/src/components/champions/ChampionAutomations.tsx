/* oxlint-disable t3code/no-untranslated-copy -- The fork-only Champions page predates the rule and has no translations yet. */
import { CHAMPION_STATUS_LABELS } from "@t3tools/client-runtime/champions";
import type { ChampionId, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, MessageSquareIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";

import { useAllScheduledTasks } from "../../state/scheduledTasks";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { tasksOfChampion } from "../scheduled/scheduledTaskChampion.logic";
import {
  ScheduledRelativeLabel,
  scheduleLabel,
  statusVariant,
} from "../scheduled/scheduledTaskParts";
import {
  automationNeedsAttention,
  type ChampionEntry,
  championActivityState,
  championEntryHealth,
  GOAL_HEALTH_LABELS,
} from "./champions.logic";
import { GOAL_HEALTH_VARIANTS } from "./championsPresentation";

const STATUS_LABELS = {
  never: "Not run yet",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
} as const;

/** An automation that is a Champion of its own: its health, and a way into its readings and findings. */
function AutomationChampionRow(props: { readonly entry: ChampionEntry }) {
  const { champion, environmentId } = props.entry;
  const resolve = useMessages();
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const health = championEntryHealth(props.entry, []);
  const activity = championActivityState(champion, nowMs);
  const broken = automationNeedsAttention(champion);
  const parts = [
    activity === null ? null : CHAMPION_STATUS_LABELS[activity],
    champion.openFindingCount > 0
      ? gt`${plural({ count: champion.openFindingCount }, { one: part`${{ count: champion.openFindingCount }} open finding`, other: part`${{ count: champion.openFindingCount }} open findings` })}`
      : null,
  ].filter((value) => value !== null);
  return (
    <li>
      <Link
        to="/champions"
        search={{ environmentId, id: champion.id }}
        className="flex items-center gap-2 p-3 hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium text-sm">{champion.name}</span>
          <span className="truncate text-muted-foreground text-xs">
            {parts.join(" · ")}
            {parts.length > 0 ? " · " : ""}
            {champion.lastCheckAt === null ? (
              gt`Not checked yet`
            ) : (
              <>
                {"checked "}
                <ScheduledRelativeLabel value={champion.lastCheckAt} />
              </>
            )}
          </span>
          {broken ? (
            <span className="truncate text-warning-foreground text-xs">
              {champion.attention[0] ?? gt`Its checks are failing`}
            </span>
          ) : null}
        </span>
        {health === null ? null : (
          <Badge variant={GOAL_HEALTH_VARIANTS[health]}>
            {resolve(GOAL_HEALTH_LABELS[health])}
          </Badge>
        )}
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </Link>
    </li>
  );
}

/**
 * The Champion's automations: Champions that run under it, then the scheduled tasks on this
 * machine that name it. Nothing when there are none.
 */
export function ChampionAutomations(props: {
  readonly environmentId: EnvironmentId;
  readonly championId: ChampionId;
  readonly automations: ReadonlyArray<ChampionEntry>;
}) {
  const source = useAllScheduledTasks().find(
    (candidate) => candidate.environmentId === props.environmentId,
  );
  const tasks = tasksOfChampion(source?.tasks ?? [], props.championId);
  if (tasks.length === 0 && props.automations.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-label="Automations">
      <div className="flex min-h-6.5 items-center">
        <h3 className="font-medium text-sm">Automations</h3>
      </div>
      <ul className="flex flex-col divide-y overflow-hidden rounded-lg border bg-card">
        {props.automations.map((entry) => (
          <AutomationChampionRow key={entry.champion.id} entry={entry} />
        ))}
        {tasks.map((task) => {
          const threadId = task.lastRunThreadId ?? task.threadId;
          return (
            <li key={task.id} className="flex items-center gap-2 p-3">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <Link
                  to="/scheduled"
                  search={{ environmentId: props.environmentId, taskId: task.id }}
                  className="truncate font-medium text-sm hover:underline"
                >
                  {task.title}
                </Link>
                <span className="truncate text-muted-foreground text-xs">
                  {scheduleLabel(task.schedule)}
                  {!task.enabled ? (
                    " · paused"
                  ) : task.nextRunAt !== null ? (
                    <>
                      {" · next "}
                      <ScheduledRelativeLabel value={task.nextRunAt} />
                    </>
                  ) : null}
                </span>
              </div>
              <Badge variant={statusVariant(task.lastRunStatus)}>
                {STATUS_LABELS[task.lastRunStatus]}
              </Badge>
              {threadId == null ? null : (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Open ${task.title} thread`}
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId: props.environmentId, threadId }}
                    />
                  }
                >
                  <MessageSquareIcon />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
