import {
  CommandId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DecisionRouter from "../decisionRouting/DecisionRouter.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  buildInferredOwnerAttentionRequest,
  extractFinalAssistantReply,
  isEligibleForInferredOwnerAttention,
  isSameCompletedRunCandidate,
  parseInferredOwnerAttentionDecision,
} from "./inferredOwnerAttention.ts";

const MAX_CONCURRENT_CLASSIFICATIONS = 4;
const MAX_REMEMBERED_RUNS = 2000;

type ThreadEventAction = "probe" | "cancel" | "ignore";

function isRunActiveStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

function classifyEventAction(event: OrchestrationV2DomainEvent): ThreadEventAction {
  switch (event.type) {
    case "run.created":
      return "cancel";
    case "run.updated":
      return event.payload.status === "completed" ? "probe" : "cancel";
    case "thread.settled":
    case "thread.archived":
    case "thread.deleted":
      return "cancel";
    case "provider-thread.updated":
      return (event.payload.pendingBackgroundTasks ?? []).length === 0 ? "probe" : "ignore";
    case "node.updated":
    case "subagent.updated":
      return isOrchestrationV2WorkActive(event.payload.status) ? "ignore" : "probe";
    case "turn-item.updated":
      return turnItemUpdateCanEndBackgroundWork(event.payload) ? "probe" : "ignore";
    case "provider-session.updated":
      return event.payload.status !== "starting" && event.payload.status !== "running"
        ? "probe"
        : "ignore";
    case "provider-session.detached":
    case "run.background-work-cancelled":
      return "probe";
    case "runtime-request.updated":
      return event.payload.status === "pending" ? "ignore" : "probe";
    default:
      return "ignore";
  }
}

export class InferredAttentionReactor extends Context.Service<
  InferredAttentionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly classifyRun: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/InferredAttentionReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const decisions = yield* DecisionRouter.DecisionRouter;
  const crypto = yield* SecureRandom.SecureRandom;
  const concurrency = yield* Semaphore.make(MAX_CONCURRENT_CLASSIFICATIONS);
  const classifiedRuns = new Set<RunId>();
  const activeRunThreads = new Set<ThreadId>();
  const quiescentThreads = new Set<ThreadId>();
  const inFlightRunByThread = new Map<ThreadId, RunId>();
  const pendingPositiveByThread = new Map<
    ThreadId,
    { readonly runId: RunId; readonly at: string }
  >();

  const rememberBounded = <T>(set: Set<T>, value: T) => {
    set.delete(value);
    set.add(value);
    while (set.size > MAX_REMEMBERED_RUNS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  };

  const rememberRun = (runId: RunId) => {
    rememberBounded(classifiedRuns, runId);
  };

  const markQuiescent = (threadId: ThreadId) => {
    if (!activeRunThreads.has(threadId)) {
      rememberBounded(quiescentThreads, threadId);
    }
  };

  const clearPendingPositive = (threadId: ThreadId, runId?: RunId) => {
    if (runId === undefined || pendingPositiveByThread.get(threadId)?.runId === runId) {
      pendingPositiveByThread.delete(threadId);
    }
  };

  const rememberPendingPositive = (threadId: ThreadId, runId: RunId, at: string) => {
    pendingPositiveByThread.delete(threadId);
    pendingPositiveByThread.set(threadId, { runId, at });
    while (pendingPositiveByThread.size > MAX_REMEMBERED_RUNS) {
      const oldest = pendingPositiveByThread.keys().next().value;
      if (oldest === undefined) break;
      pendingPositiveByThread.delete(oldest);
    }
  };

  const applyPendingPositive = Effect.fn("InferredAttentionReactor.applyPendingPositive")(
    function* (threadId: ThreadId) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const pending = pendingPositiveByThread.get(threadId);
        if (pending === undefined) return;
        const { runId, at } = pending;

        const shell = yield* projections.getThreadShell(threadId);
        if (shell === null || !isSameCompletedRunCandidate(shell, runId)) {
          clearPendingPositive(threadId, runId);
          rememberRun(runId);
          if (shell === null) markQuiescent(threadId);
          return;
        }

        const records = yield* projections.getThreadRecords(threadId, []);
        if (records.thread.inferredOwnerAttention?.runId === runId) {
          clearPendingPositive(threadId, runId);
          rememberRun(runId);
          markQuiescent(threadId);
          return;
        }

        if (!isEligibleForInferredOwnerAttention(shell, runId)) {
          // Same completed run is temporarily masked (for example by background work);
          // keep the positive decision pending until the next idle probe applies it.
          return;
        }

        const uuid = yield* crypto.uuidV4();
        yield* engine.dispatch({
          type: "thread.inferred-attention.set",
          commandId: CommandId.make(`server:inferred-attention:${threadId}:${uuid}`),
          threadId,
          inferredOwnerAttention: { runId, at },
        });

        const afterRecords = yield* projections.getThreadRecords(threadId, []);
        if (afterRecords.thread.inferredOwnerAttention?.runId === runId) {
          clearPendingPositive(threadId, runId);
          rememberRun(runId);
          markQuiescent(threadId);
          return;
        }

        const afterShell = yield* projections.getThreadShell(threadId);
        if (afterShell === null || !isSameCompletedRunCandidate(afterShell, runId)) {
          clearPendingPositive(threadId, runId);
          rememberRun(runId);
          if (afterShell === null) markQuiescent(threadId);
          return;
        }

        if (!isEligibleForInferredOwnerAttention(afterShell, runId)) {
          return;
        }
      }
    },
  );

  const classifyRun = Effect.fn("InferredAttentionReactor.classifyRun")(
    function* (threadId: ThreadId, runId: RunId) {
      if (classifiedRuns.has(runId)) return;
      if (pendingPositiveByThread.get(threadId)?.runId === runId) {
        yield* applyPendingPositive(threadId);
        return;
      }
      const shell = yield* projections.getThreadShell(threadId);
      if (shell === null || !isEligibleForInferredOwnerAttention(shell, runId)) return;

      const records = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["assistant"],
        messageRunIds: [runId],
      });
      if (records.thread.inferredOwnerAttention?.runId === runId) {
        rememberRun(runId);
        markQuiescent(threadId);
        return;
      }

      const reply = extractFinalAssistantReply(records.messages, runId);
      if (reply === null) {
        rememberRun(runId);
        markQuiescent(threadId);
        return;
      }

      const request = buildInferredOwnerAttentionRequest({
        threadTitle: shell.title,
        finalAssistantReply: reply,
        parkedWaitTitles: (shell.parkedWaits ?? []).map((wait) => wait.title),
      });

      const decision = yield* concurrency
        .withPermits(1)(decisions.decide(request))
        .pipe(
          Effect.catch((error) =>
            Effect.logDebug("inferred owner attention skipped", {
              threadId,
              runId,
              error: error.message,
            }).pipe(Effect.as(null)),
          ),
        );
      if (decision === null || !parseInferredOwnerAttentionDecision(decision)) {
        // Remember only after the check completes so an interrupted in-flight fiber never poisons
        // a run from being checked once it becomes idle.
        rememberRun(runId);
        markQuiescent(threadId);
        return;
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const at = DateTime.formatIso(shell.latestRunCompletedAt ?? DateTime.makeUnsafe(nowMs));
      rememberPendingPositive(threadId, runId, at);
      if (inFlightRunByThread.get(threadId) === runId) {
        inFlightRunByThread.delete(threadId);
      }
      yield* applyPendingPositive(threadId);
    },
    (effect, threadId, runId) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logDebug("inferred owner attention check failed", { threadId, runId, error }),
        ),
        Effect.catchDefect((defect) =>
          Effect.logDebug("inferred owner attention check defect", { threadId, runId, defect }),
        ),
      ),
  );

  const start: InferredAttentionReactor["Service"]["start"] = Effect.fn(
    "InferredAttentionReactor.start",
  )(function* () {
    // Separate lightweight eligibility probes from in-flight classifier calls so duplicate
    // completion events for the same run never interrupt its active classification.
    const probes = yield* FiberMap.make<ThreadId>();
    const classifications = yield* FiberMap.make<ThreadId>();

    const probeThread = Effect.fn("InferredAttentionReactor.probeThread")(
      function* (threadId: ThreadId) {
        if (pendingPositiveByThread.has(threadId)) {
          yield* applyPendingPositive(threadId);
          if (pendingPositiveByThread.has(threadId) || quiescentThreads.has(threadId)) {
            return;
          }
        }
        const shell = yield* projections.getThreadShell(threadId);
        if (shell === null) {
          markQuiescent(threadId);
          return;
        }
        if (shell.activeRunId !== null) {
          rememberBounded(activeRunThreads, threadId);
          quiescentThreads.delete(threadId);
          return;
        }
        if (!isSameCompletedRunCandidate(shell)) {
          markQuiescent(threadId);
          return;
        }
        const runId = shell.latestRunId;
        if (runId === null || classifiedRuns.has(runId)) {
          markQuiescent(threadId);
          return;
        }
        if (
          shell.standing?.state === "needs_you" &&
          shell.standing.reason === "inferred" &&
          shell.standing.inferredRunId === runId
        ) {
          rememberRun(runId);
          markQuiescent(threadId);
          return;
        }
        if (!isEligibleForInferredOwnerAttention(shell)) return;
        if (
          pendingPositiveByThread.get(threadId)?.runId === runId ||
          inFlightRunByThread.get(threadId) === runId
        ) {
          return;
        }
        inFlightRunByThread.set(threadId, runId);
        yield* FiberMap.run(
          classifications,
          threadId,
          classifyRun(threadId, runId).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (inFlightRunByThread.get(threadId) === runId) {
                  inFlightRunByThread.delete(threadId);
                }
              }),
            ),
          ),
        );
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logDebug("inferred owner attention probe failed", { threadId, error }),
          ),
          Effect.catchDefect((defect) =>
            Effect.logDebug("inferred owner attention probe defect", { threadId, defect }),
          ),
        ),
    );

    const onEvent = (event: OrchestrationV2DomainEvent) => {
      const action = classifyEventAction(event);
      if (action === "ignore") return Effect.void;
      if (action === "cancel") {
        return Effect.sync(() => {
          inFlightRunByThread.delete(event.threadId);
          pendingPositiveByThread.delete(event.threadId);
          if (event.type === "run.created") {
            rememberBounded(activeRunThreads, event.threadId);
            quiescentThreads.delete(event.threadId);
          } else if (event.type === "run.updated") {
            if (isRunActiveStatus(event.payload.status)) {
              rememberBounded(activeRunThreads, event.threadId);
              quiescentThreads.delete(event.threadId);
            } else {
              activeRunThreads.delete(event.threadId);
              rememberBounded(quiescentThreads, event.threadId);
            }
          } else {
            activeRunThreads.delete(event.threadId);
            if (event.type === "thread.deleted") {
              quiescentThreads.delete(event.threadId);
            } else {
              rememberBounded(quiescentThreads, event.threadId);
            }
          }
        }).pipe(
          Effect.andThen(
            Effect.all([
              FiberMap.remove(probes, event.threadId),
              FiberMap.remove(classifications, event.threadId),
            ]),
          ),
          Effect.asVoid,
        );
      }
      if (event.type === "run.updated") {
        activeRunThreads.delete(event.threadId);
        quiescentThreads.delete(event.threadId);
        if (classifiedRuns.has(event.payload.id)) {
          rememberBounded(quiescentThreads, event.threadId);
          return Effect.void;
        }
        if (inFlightRunByThread.get(event.threadId) === event.payload.id) {
          return Effect.void;
        }
      } else if (
        activeRunThreads.has(event.threadId) ||
        quiescentThreads.has(event.threadId) ||
        (inFlightRunByThread.has(event.threadId) && !pendingPositiveByThread.has(event.threadId))
      ) {
        // Secondary background-work/session/node events cannot make an active-run, quiescent,
        // or already-classifying thread eligible; skip SQLite shell reads until state changes.
        return Effect.void;
      }
      return FiberMap.run(probes, event.threadId, probeThread(event.threadId)).pipe(Effect.asVoid);
    };

    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, onEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Inferred attention event stream failed", { cause }),
        ),
      ),
    );
  });

  return InferredAttentionReactor.of({ start, classifyRun });
});

export const layer = Layer.effect(InferredAttentionReactor, make);
