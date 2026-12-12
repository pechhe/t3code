import type { ChampionSummary, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";

import { ScheduledRelativeLabel } from "../scheduled/scheduledTaskParts";
import { Badge } from "../ui/badge";
import {
  type ChampionEntry,
  type ChampionGoalHealthStatus,
  type GoalHealthEvidence,
  GOAL_HEALTH_LABELS,
  type OpenChampionCase,
  automationProblems,
} from "./champions.logic";

function Row(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0 wrap-break-word whitespace-pre-wrap">{props.children}</dd>
    </>
  );
}

/**
 * How the goal stands now: the live problems and missing evidence that decide it, then the
 * latest review's reasons and what changed. Current problems outrank an older review.
 */
export function ChampionGoalHealth(props: {
  readonly environmentId: EnvironmentId;
  readonly champion: ChampionSummary;
  readonly nowMs: number;
  readonly health: ChampionGoalHealthStatus | null;
  /** Null until the Champion's metrics load. */
  readonly evidence: GoalHealthEvidence | null;
  /** Attention lines that are problems, such as a folder that can't be saved or a failing check. */
  readonly problems: ReadonlyArray<string>;
  readonly automations: ReadonlyArray<ChampionEntry>;
  /** The champion this one is an automation of; its goal review covers this one. */
  readonly parent: ChampionEntry | null;
  readonly cases: ReadonlyArray<OpenChampionCase>;
}) {
  const { champion, health } = props;
  const resolve = useMessages();
  const gt = useGT();
  // An automation's own earlier review was superseded when its parent took over reviewing it.
  // A review from before health assessments keeps only its words; its old mark is never shown.
  const review = props.parent ? undefined : champion.goalHealth;
  const legacy = props.parent || review !== undefined ? undefined : champion.goalScore;
  const brokenAutomations = automationProblems(props.automations, props.nowMs, resolve);
  const breached = props.evidence?.breached ?? [];
  const missing = props.evidence?.missing ?? [];
  return (
    <section className="flex flex-col gap-2" aria-label={gt`Goal health`}>
      <div className="flex min-h-6.5 items-center justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Goal health</T>
        </h3>
      </div>
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-3 text-sm">
        {breached.length > 0 || champion.hasOpenAlarm || props.problems.length > 0 ? (
          <ul className="flex flex-col gap-1 text-warning-foreground text-xs">
            {champion.hasOpenAlarm ? (
              <li>
                <T>An alarm is open: a reading went past its alarm value.</T>
              </li>
            ) : null}
            {breached.map((item) => (
              <li key={item.name}>
                <T>
                  Outside target: <Var>{item.name}</Var> at <Var>{item.reading}</Var>
                </T>
              </li>
            ))}
            {props.problems.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {missing.length > 0 ? (
          <ul className="flex flex-col gap-1 text-xs">
            {missing.map((item) => (
              <li key={item.name}>
                <T>
                  <span className="text-muted-foreground">Missing evidence:</span>{" "}
                  <Var>{item.name}</Var> (<Var>{item.why}</Var>)
                </T>
              </li>
            ))}
          </ul>
        ) : null}
        {brokenAutomations.length > 0 ? (
          <ul className="flex flex-col gap-1 text-warning-foreground text-xs">
            {brokenAutomations.map(({ child, problem }) => (
              <li key={child.champion.id} className="wrap-anywhere">
                {/* Preserve the explicit space in the translated message key. */}
                {/* oxfmt-ignore */}
                <T>
                  Automation{" "}
                  <Var>
                    <Link
                      to="/champions"
                      search={{ environmentId: child.environmentId, id: child.champion.id }}
                      className="underline underline-offset-2"
                    >
                      {child.champion.name}
                    </Link>
                  </Var>{" "}
                  needs attention:{" "}
                  <Var>{problem}</Var>
                </T>
              </li>
            ))}
          </ul>
        ) : null}
        {review ? (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <Row label={gt`Latest review`}>
              {resolve(GOAL_HEALTH_LABELS[review.status])}
              <span className="text-muted-foreground">
                {" · "}
                <ScheduledRelativeLabel value={review.observedAt} />
              </span>
            </Row>
            {health !== null && health !== review.status ? (
              <Row label={gt`Now`}>
                <T>
                  <Var>{resolve(GOAL_HEALTH_LABELS[health])}</Var>: what is wrong now outranks this
                  review.
                </T>
              </Row>
            ) : null}
            <Row label={gt`Why`}>{review.reasons}</Row>
            <Row label={gt`What changed`}>{review.change}</Row>
          </dl>
        ) : props.parent ? (
          <p className="text-muted-foreground text-xs">
            <T>
              Reviewed with its parent,{" "}
              <Var>
                <Link
                  to="/champions"
                  search={{
                    environmentId: props.parent.environmentId,
                    id: props.parent.champion.id,
                  }}
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  {props.parent.champion.name}
                </Link>
              </Var>
              .
            </T>
          </p>
        ) : (
          <p className="text-muted-foreground text-xs">
            <T>No goal review has assessed its health yet.</T>
          </p>
        )}
        {legacy && (legacy.reasons.trim() || legacy.change.trim()) ? (
          <div className="flex flex-col gap-1 border-t pt-2 text-muted-foreground text-xs">
            <p>
              <T>
                Historic review from before health assessments (
                <Var>
                  <ScheduledRelativeLabel value={legacy.at} />
                </Var>
                ). It doesn&apos;t count as current health.
              </T>
            </p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              {legacy.reasons.trim() ? <Row label={gt`Why`}>{legacy.reasons}</Row> : null}
              {legacy.change.trim() ? <Row label={gt`What changed`}>{legacy.change}</Row> : null}
            </dl>
          </div>
        ) : null}
        {props.cases.length > 0 ? (
          <div className="flex flex-col gap-1.5 border-t pt-2">
            <p className="text-muted-foreground text-xs">
              <T>Open findings and their cases</T>
            </p>
            <ul className="flex flex-col gap-1 text-xs">
              {props.cases.map(({ finding, returned }) => (
                <li key={finding.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="min-w-0 wrap-break-word font-medium">{finding.title}</span>
                  {finding.alarm ? (
                    <Badge variant="warning">{gt({ context: "a Champion finding" })`Alarm`}</Badge>
                  ) : null}
                  {returned ? (
                    <Badge variant="info">{gt`Came back after it was settled`}</Badge>
                  ) : null}
                  {finding.escalationThreadId ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{
                        environmentId: props.environmentId,
                        threadId: finding.escalationThreadId,
                      }}
                      className="underline-offset-2 hover:underline"
                    >
                      <T>Open case</T>
                    </Link>
                  ) : (
                    <span className="text-muted-foreground">
                      <T>No case yet</T>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
