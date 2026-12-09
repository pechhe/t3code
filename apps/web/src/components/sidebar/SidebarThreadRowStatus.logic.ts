import { backgroundWorkIsOnlyWatches } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { subagentActivityLabel } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import type { useSubagentActivity } from "../../state/entities";
import type { SidebarThreadSummary } from "../../types";
import type { SidebarSweepAction } from "./SidebarThreadRow";
import { SUBAGENT_STATUS_PRESENTATION } from "../chat/subagentStatusPresentation";
import {
  shouldRecedeThreadListRow,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  hasPlanReadyPrompt,
  isReleasingWaits,
  threadStandingAttention,
  waitsOnPersonDetail,
} from "../Sidebar.logic";

type WaitsOnPerson = NonNullable<SidebarThreadSummary["standing"]>["waitsOnPerson"];

function needsYouLabel(waits: WaitsOnPerson, resolve: MessageResolver): string {
  if (waits === undefined) return resolve(msg`Needs you`);
  return resolve(msg`Needs you · ${{ detail: resolve(waitsOnPersonDetail(waits)) }}`);
}

export function resolveSidebarThreadRowStatus(input: {
  thread: SidebarThreadSummary;
  status: ThreadListStatus;
  isUnread: boolean;
  isWoke: boolean;
  isActive: boolean;
  isSelected: boolean;
  variantAction: SidebarSweepAction;
  subagentActivity: ReturnType<typeof useSubagentActivity>;
  resolve: MessageResolver;
  /** The owner's last visit, which clears a Check wait or Wait gave up flag before the server's does. */
  lastVisitedAt?: string | null | undefined;
}) {
  const { thread, status, isUnread, isWoke, subagentActivity, variantAction, resolve } = input;
  // Own requests come first, so only a thread with none speaks for its subagent.
  const delegatedRequestLabel =
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    subagentActivity !== null &&
    (subagentActivity.status === "approval" || subagentActivity.status === "input")
      ? subagentActivityLabel(subagentActivity)
      : null;
  // Background work always recedes when it is not selected: an unread parent
  // completion must not pull a still-working thread back into the foreground.
  // Ready and action-required rows keep their unread and wake prominence.
  // Standing adds a stalled child and an owner-only wait; a more specific status still wins.
  const standingAttention =
    thread.standing?.question !== undefined ||
    thread.standing?.reason === "inferred" ||
    status === "waiting" ||
    status === "ready"
      ? threadStandingAttention(thread.standing, thread.parkedWaitGaveUp, input.lastVisitedAt)
      : null;
  const standingWait =
    thread.standing?.state === "waiting" && (status === "waiting" || status === "ready")
      ? thread.standing.waitCategory === "landing"
        ? isReleasingWaits(thread.parkedWaits)
          ? resolve(msg`Releasing`)
          : resolve(msg`Landing`)
        : resolve(msg({ context: "thread status" })`Waiting`)
      : null;
  const seenFailure =
    thread.standing?.state === "finished" &&
    thread.latestRun?.status === "failed" &&
    status === "ready";
  const planReady = status === "ready" && hasPlanReadyPrompt(thread);
  const championEscalation =
    status === "ready" && thread.champion?.kind === "escalation" ? thread.champion : null;
  const championEscalationStatus =
    championEscalation === null
      ? null
      : championEscalation.resolved === true
        ? {
            label: resolve(msg({ context: "thread status" })`Done`),
            icon: "done" as const,
            className: "text-success",
          }
        : championEscalation.severity === "decision"
          ? {
              label: resolve(msg`Needs you`),
              icon: "input" as const,
              className: "text-indigo-600 dark:text-indigo-300",
            }
          : championEscalation.severity === "incident"
            ? {
                label: resolve(msg({ context: "thread status: champion incident" })`Alert`),
                icon: "alert" as const,
                className: "text-error-foreground",
              }
            : championEscalation.severity === "stuck"
              ? {
                  label: resolve(msg({ context: "thread status: champion stuck" })`Stuck`),
                  icon: "waiting" as const,
                  className: "text-warning-foreground",
                }
              : null;
  const shouldRecede =
    standingAttention === null &&
    !planReady &&
    !(championEscalation !== null && !championEscalation.resolved) &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke,
      isActive: input.isActive,
      isSelected: input.isSelected,
    });
  const runStatus =
    standingAttention !== "needs_you" && (status === "preparing" || status === "working")
      ? {
          label:
            status === "preparing"
              ? resolve(msg`Setting up`)
              : thread.goal?.status === "active"
                ? resolve(msg({ context: "thread status: working on a goal" })`Goal`)
                : resolve(msg({ context: "thread status" })`Working`),
          icon: "working" as const,
          className: "text-info-foreground",
        }
      : standingAttention === "needs_you"
        ? {
            label: needsYouLabel(thread.standing?.waitsOnPerson, resolve),
            icon: "input" as const,
            className: "text-indigo-600 dark:text-indigo-300",
          }
        : standingAttention === "check_wait"
          ? {
              label: resolve(msg`Check wait`),
              icon: "waiting" as const,
              className: "text-warning-foreground",
            }
          : standingAttention === "gave_up"
            ? {
                label: resolve(msg`Wait gave up`),
                icon: "waiting" as const,
                className: "text-warning-foreground",
              }
            : standingAttention === "stalled"
              ? {
                  label: resolve(msg`Stalled`),
                  icon: "waiting" as const,
                  className: "text-warning-foreground",
                }
              : status === "waiting" && subagentActivity !== null
                ? {
                    label: subagentActivityLabel(subagentActivity),
                    icon:
                      subagentActivity.status === "working"
                        ? ("working" as const)
                        : ("waiting" as const),
                    className: SUBAGENT_STATUS_PRESENTATION[subagentActivity.status].className,
                  }
                : standingWait !== null
                  ? {
                      label: standingWait,
                      icon: "waiting" as const,
                      className: "text-muted-foreground",
                    }
                  : status === "waiting"
                    ? {
                        label: backgroundWorkIsOnlyWatches(thread.pendingBackgroundTasks ?? [])
                          ? resolve(msg`Watching`)
                          : resolve(msg({ context: "thread status" })`Waiting`),
                        icon: "waiting" as const,
                        className: "text-muted-foreground",
                      }
                    : status === "approval"
                      ? {
                          label:
                            delegatedRequestLabel ??
                            resolve(msg({ context: "thread status: needs approval" })`Approval`),
                          icon: "approval" as const,
                          className: "text-warning-foreground",
                        }
                      : status === "input"
                        ? {
                            label:
                              delegatedRequestLabel ??
                              resolve(msg({ context: "thread status: needs user input" })`Input`),
                            icon: "input" as const,
                          }
                        : status === "request"
                          ? {
                              label: resolve(
                                msg({ context: "thread status: guest request" })`Request`,
                              ),
                              icon: "request" as const,
                            }
                          : status === "limited"
                            ? {
                                label: resolve(
                                  msg({ context: "thread status: usage limited" })`Limited`,
                                ),
                                icon: "failed" as const,
                                className: "text-warning-foreground",
                              }
                            : status === "failed"
                              ? {
                                  label: resolve(msg({ context: "thread status" })`Failed`),
                                  icon: "failed" as const,
                                  className: "text-error-foreground",
                                }
                              : seenFailure
                                ? {
                                    label: resolve(msg({ context: "thread status" })`Failed`),
                                    icon: "failed" as const,
                                    className: "text-muted-foreground",
                                  }
                                : planReady
                                  ? {
                                      label: resolve(
                                        msg({
                                          context: "thread status: a plan awaits review",
                                        })`Plan ready`,
                                      ),
                                      icon: "input" as const,
                                      className: "text-violet-600 dark:text-violet-300",
                                    }
                                  : isWoke
                                    ? {
                                        label: resolve(
                                          msg({ context: "thread status: woke from snooze" })`Woke`,
                                        ),
                                        icon: "woke" as const,
                                        className: "text-warning-foreground",
                                      }
                                    : championEscalationStatus !== null
                                      ? championEscalationStatus
                                      : isUnread && variantAction !== "unsnooze"
                                        ? {
                                            label: resolve(msg({ context: "thread status" })`Done`),
                                            icon: "done" as const,
                                            className: "text-success",
                                          }
                                        : null;
  const topStatus =
    status === "connecting" || status === "reconnecting" || status === "offline"
      ? {
          label:
            status === "connecting"
              ? resolve(msg`Connecting`)
              : status === "reconnecting"
                ? resolve(msg`Reconnecting`)
                : resolve(msg`Offline`),
          icon: "connection" as const,
          className: "text-muted-foreground",
        }
      : runStatus;
  return { delegatedRequestLabel, standingAttention, planReady, shouldRecede, topStatus };
}
