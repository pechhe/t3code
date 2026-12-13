import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  activeRunOf,
  ARC_RUN_ANSWER,
  PERSISTENT_CONTINUE_PROMPT,
  needsOwnerAnswer,
  runDeadlinePassed,
} from "./arcRun.ts";
import { persistentRecoverySource } from "./persistentRecovery.ts";
import { UNATTENDED_CONTINUATION_MESSAGE_PREFIX } from "./serverContinuation.ts";

export class UnattendedReactor extends Context.Service<
  UnattendedReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/UnattendedReactor") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // Only the existing bounded objective can redirect a live, free-form question to its lead.
  const answerQuestion = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const request = yield* projections.getRuntimeRequest(threadId, requestId);
    if (
      request?.kind !== "user_input" ||
      request.status !== "pending" ||
      request.responseCapability.type !== "live"
    )
      return;
    const records = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_input_request"],
    });
    const run = activeRunOf(records.thread);
    if (
      run?.state !== "active" ||
      records.thread.ownerWait !== undefined ||
      runDeadlinePassed(run, yield* DateTime.now)
    )
      return;
    const item = records.turnItems.find(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
    );
    if (
      item?.type !== "user_input_request" ||
      item.questions.length === 0 ||
      needsOwnerAnswer(item.questions)
    )
      return;
    yield* engine.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`server:unattended-answer:${requestId}`),
      threadId,
      requestId,
      answers: Object.fromEntries(item.questions.map((question) => [question.id, ARC_RUN_ANSWER])),
    });
  });

  const recover = Effect.fn("Persistent.recover")(
    function* (threadId: ThreadId, expected?: string) {
      const source = yield* persistentRecoverySource(projections, threadId, expected);
      if (source === undefined) return;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:unattended-continuation:${source.id}`),
        threadId,
        messageId: MessageId.make(`${UNATTENDED_CONTINUATION_MESSAGE_PREFIX}${source.id}`),
        text: PERSISTENT_CONTINUE_PROMPT,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: "Persistent: continuing unfinished work",
          detail: PERSISTENT_CONTINUE_PROMPT,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, threadId, _expected?: string) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Persistent recovery failed", { threadId, cause }),
        ),
      ),
  );

  const handle: UnattendedReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.status === "pending"
      ) {
        return yield* answerQuestion(event.threadId, event.payload.id);
      }
      if (event.type === "turn-item.updated" && event.payload.type === "user_input_request") {
        return yield* answerQuestion(event.threadId, event.payload.requestId);
      }
      if (
        event.type === "run.updated" &&
        event.payload.status === "completed" &&
        event.payload.persistentActivation !== undefined
      ) {
        return yield* recover(event.threadId, event.payload.id);
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Thread recovery failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  // Once on startup, not a timer. The same source ID deduplicates a racing completion event.
  const sweep = Effect.gen(function* () {
    const rows = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.persistent') = 1`;
    for (const row of rows) yield* recover(ThreadId.make(row.thread_id));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Persistent startup recovery failed", { cause }),
    ),
  );

  const start: UnattendedReactor["Service"]["start"] = () =>
    forkParked(
      Effect.all([Stream.runForEach(engine.streamDomainEvents, handle), sweep], {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Thread recovery stream failed", { cause })),
      ),
    );

  return { start, handle, sweep } satisfies UnattendedReactor["Service"];
});

export const layer = Layer.effect(UnattendedReactor, make);
