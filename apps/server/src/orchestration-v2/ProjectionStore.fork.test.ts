import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");

const providerInstanceId = modelSelection.instanceId;

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

const addRolledBackRecoveryCandidate = Effect.fn("addRolledBackRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:rolled-back`);
  const runId = RunId.make(`run:${suffix}:rolled-back`);
  const rootNodeId = NodeId.make(`node:${suffix}:rolled-back`);
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${suffix}:rolled-back`),
    rootNodeId,
    activeAttemptId: null,
    status: "running" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Rolled-back recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-created`),
    type: "run.created",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: run,
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:rolled-back`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "abandoned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-rolled-back`),
    type: "run.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: { ...run, status: "rolled_back", completedAt: now },
  });

  return threadId;
});

const withReaderStore = <A, E>(
  use: Effect.Effect<A, E, ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "projection-reader-" });
    return yield* use.pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(`${directory}/state.sqlite`)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const branchPullRequestThreadsReadUnarchivedBranches = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const legacyLink = {
    projectId: ProjectId.make("project:branch-prs"),
    repository: "acme/project",
    number: 7,
    url: "https://github.com/acme/project/pull/7",
  };
  const create = (
    id: string,
    input: {
      readonly branch: string | null;
      readonly archived?: boolean;
      readonly settled?: boolean;
      readonly branchPullRequest?: typeof legacyLink;
      readonly linkedPullRequest?: typeof legacyLink;
    },
  ) => {
    const threadId = ThreadId.make(id);
    return store.apply({
      id: EventId.make(`event:${id}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: legacyLink.projectId,
        title: id,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: input.branch,
        worktreePath: null,
        ...(input.branchPullRequest === undefined
          ? {}
          : { branchPullRequest: input.branchPullRequest }),
        ...(input.linkedPullRequest === undefined
          ? {}
          : { linkedPullRequest: input.linkedPullRequest }),
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: input.settled === true ? ("settled" as const) : null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
  };
  yield* create("thread:branch", { branch: "feature/a", linkedPullRequest: legacyLink });
  yield* create("thread:detected-only", { branch: null, branchPullRequest: legacyLink });
  yield* create("thread:settled", { branch: "feature/b", settled: true });
  yield* create("thread:no-branch", { branch: null });
  yield* create("thread:archived", { branch: "feature/c", archived: true });

  // The SQL test layer shares one database, so look only at this test's project.
  const ids = (threads: ReadonlyArray<{ readonly id: ThreadId; readonly projectId: ProjectId }>) =>
    threads
      .filter((thread) => thread.projectId === legacyLink.projectId)
      .map((thread) => thread.id)
      .toSorted();
  const all = yield* store.getPullRequestSnapshot({ unsettledOnly: false });
  assert.deepEqual(ids(all.threads), ["thread:branch", "thread:detected-only", "thread:settled"]);
  assert.deepEqual(ids((yield* store.getPullRequestSnapshot({ unsettledOnly: true })).threads), [
    "thread:branch",
    "thread:detected-only",
  ]);
  assert.deepEqual(
    ids(
      (yield* store.getPullRequestSnapshot({
        threadId: ThreadId.make("thread:settled"),
        unsettledOnly: false,
      })).threads,
    ),
    ["thread:settled"],
  );
  // A legacy single link reads as the thread's pull request list, as the shell shows it.
  const branch = all.threads.find((thread) => thread.id === "thread:branch");
  assert.deepEqual(branch?.linkedPullRequest, legacyLink);
  assert.equal(branch?.pullRequests?.length, 1);
});

const assertProjectScopedShells = Effect.fn("assertProjectScopedShells")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make(`project:${suffix}:a`);
  const otherProjectId = ProjectId.make(`project:${suffix}:b`);
  const activeThreadId = ThreadId.make(`thread:${suffix}:a-active`);
  const archivedThreadId = ThreadId.make(`thread:${suffix}:a-archived`);
  const forkThreadId = ThreadId.make(`thread:${suffix}:a-fork`);
  const sourceThreadId = ThreadId.make(`thread:${suffix}:b-source`);
  const otherThreadId = ThreadId.make(`thread:${suffix}:b-other`);
  const sourceRunId = RunId.make(`run:${suffix}:b-source`);
  const sourceNodeId = NodeId.make(`node:${suffix}:b-source`);
  const createThread = (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly archived?: boolean;
    readonly forkedFromRunOf?: ThreadId;
  }) =>
    projectionStore.apply({
      id: EventId.make(`event:${input.threadId}:created`),
      type: "thread.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: input.threadId,
        projectId: input.projectId,
        title: input.threadId,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage:
          input.forkedFromRunOf === undefined
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
            : {
                parentThreadId: input.forkedFromRunOf,
                relationshipToParent: "fork",
                rootThreadId: input.forkedFromRunOf,
              },
        forkedFrom:
          input.forkedFromRunOf === undefined
            ? null
            : { type: "run", threadId: input.forkedFromRunOf, runId: sourceRunId },
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });

  yield* createThread({ threadId: sourceThreadId, projectId: otherProjectId, archived: true });
  yield* createThread({ threadId: otherThreadId, projectId: otherProjectId });
  yield* createThread({ threadId: activeThreadId, projectId });
  yield* createThread({ threadId: archivedThreadId, projectId, archived: true });
  yield* createThread({ threadId: forkThreadId, projectId, forkedFromRunOf: sourceThreadId });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-run`),
    type: "run.created",
    threadId: sourceThreadId,
    runId: sourceRunId,
    nodeId: sourceNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: sourceRunId,
      threadId: sourceThreadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${suffix}:source-user`),
      rootNodeId: sourceNodeId,
      activeAttemptId: null,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-item`),
    type: "turn-item.updated",
    threadId: sourceThreadId,
    runId: sourceRunId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`turn-item:${suffix}:source`),
      threadId: sourceThreadId,
      runId: sourceRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(`message:${suffix}:source-assistant`),
      text: "Source answer",
      streaming: false,
    },
  });

  const unscoped = yield* projectionStore.getShellSnapshot();
  const inProject = (thread: { readonly projectId: ProjectId }) => thread.projectId === projectId;
  const active = yield* projectionStore.getShellSnapshot({ projectId, location: "active" });
  assert.deepEqual(active.threads, unscoped.threads.filter(inProject));
  assert.deepEqual(active.archivedThreads, []);
  assert.sameMembers(
    active.threads.map((thread) => thread.id),
    [activeThreadId, forkThreadId],
  );
  const fork = active.threads.find((thread) => thread.id === forkThreadId);
  assert.isAbove(fork?.visibleItemCount ?? 0, 0);

  const all = yield* projectionStore.getShellSnapshot({ projectId });
  assert.deepEqual(all.threads, active.threads);
  assert.deepEqual(all.archivedThreads, unscoped.archivedThreads.filter(inProject));
  assert.sameMembers(
    all.archivedThreads.map((thread) => thread.id),
    [archivedThreadId],
  );
  const chosen = yield* projectionStore.getShellSnapshot({
    threadIds: [forkThreadId, archivedThreadId, otherThreadId],
  });
  assert.deepEqual(
    chosen.threads,
    unscoped.threads.filter((thread) => thread.id === forkThreadId || thread.id === otherThreadId),
  );
  assert.deepEqual(
    chosen.archivedThreads,
    unscoped.archivedThreads.filter((thread) => thread.id === archivedThreadId),
  );
  const missingThreadId = ThreadId.make(`thread:${suffix}:missing`);
  const targeted = yield* projectionStore.getShellSnapshot({
    threadIds: [forkThreadId, archivedThreadId, missingThreadId],
  });
  for (const threadId of [forkThreadId, archivedThreadId, missingThreadId]) {
    assert.deepEqual(
      [...targeted.threads, ...targeted.archivedThreads].find((shell) => shell.id === threadId) ??
        null,
      yield* projectionStore.getThreadShell(threadId),
    );
  }
  return { projectId, activeThreadId, forkThreadId, otherThreadId };
});

it.effect("reads a delegated child's active turn items beside its runs for task progress", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delegated-child-progress");
    const controls = yield* store.getDelegatedChildControls(threadId, {
      taskIds: [],
      windowSize: 100,
    });
    // The running command is background work `delegatedTaskProgress` must see.
    assert.deepEqual(
      controls.turnItems.map((item) => [item.type, item.status]),
      [["command_execution", "running"]],
    );
    assert.lengthOf(controls.runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "full reads include provider threads the thread's nodes own and filter turn items by type in order",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("owned-provider-thread");
      const otherThreadId = yield* addRolledBackRecoveryCandidate("owned-provider-thread:other");
      const initial = yield* store.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const ownerNodeId = run.rootNodeId!;
      const at = initial.updatedAt;
      yield* store.apply({
        id: EventId.make("event:owned-provider-thread:node"),
        type: "node.updated",
        threadId,
        runId: run.id,
        nodeId: ownerNodeId,
        driver,
        occurredAt: at,
        payload: {
          id: ownerNodeId,
          threadId,
          runId: run.id,
          rootNodeId: ownerNodeId,
          parentNodeId: null,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: at,
          completedAt: at,
        },
      });
      const providerThread = (suffix: string, owner: NodeId | null) =>
        store.apply({
          id: EventId.make(`event:owned-provider-thread:${suffix}`),
          type: "provider-thread.updated",
          threadId: otherThreadId,
          occurredAt: at,
          payload: {
            id: ProviderThreadId.make(`provider-thread:owned:${suffix}`),
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: otherThreadId,
            ownerNodeId: owner,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
          },
        });
      yield* providerThread("owned", ownerNodeId);
      yield* providerThread("unowned", null);
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads.map(
          (thread) => thread.id,
        ),
        [ProviderThreadId.make("provider-thread:owned:owned")],
      );

      const command = initial.turnItems[0]!;
      for (const [suffix, ordinal] of [
        ["late", 9],
        ["early", 0],
      ] as const) {
        yield* store.apply({
          id: EventId.make(`event:owned-provider-thread:item:${suffix}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: { ...command, id: TurnItemId.make(`item:typed:${suffix}`), ordinal },
        });
      }
      const typed = (types: ReadonlyArray<typeof command.type>) =>
        store
          .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: types })
          .pipe(Effect.map(({ turnItems }) => turnItems.map((item) => item.id)));
      assert.deepEqual(yield* typed([command.type, "secret_request"]), [
        TurnItemId.make("item:typed:early"),
        command.id,
        TurnItemId.make("item:typed:late"),
      ]);
      assert.deepEqual(yield* typed(["secret_request"]), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "getThreadSnapshotWindow keeps whole-thread compactionSummary when older compactions sit outside the window",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-compaction-summary-window");
      const runId = RunId.make("run-compaction-summary-window");
      yield* store.apply({
        id: EventId.make("event-thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-1"),
          title: "Compaction summary",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event-run"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-compaction-summary-trigger"),
          rootNodeId: NodeId.make("node-root"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      for (const [ordinal, before, after] of [
        [1, 150_000, 30_000],
        [2, 90_000, 20_000],
      ] as const) {
        yield* store.apply({
          id: EventId.make(`event-comp-${ordinal}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item-comp-${ordinal}`),
            threadId,
            runId,
            nodeId: NodeId.make("node-root"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "compaction",
            driver: ProviderDriverKind.make("pi"),
            beforeTokenCount: before,
            afterTokenCount: after,
          },
        });
      }
      for (let ordinal = 3; ordinal <= 8; ordinal += 1) {
        yield* store.apply({
          id: EventId.make(`event-msg-${ordinal}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item-msg-${ordinal}`),
            threadId,
            runId,
            nodeId: NodeId.make("node-root"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`msg-${ordinal}`),
            text: `Reply ${ordinal}`,
            streaming: false,
          },
        });
      }
      const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 2 });
      assert.isFalse(window.projection.turnItems.some((item) => item.type === "compaction"));
      assert.deepEqual(window.projection.compactionSummary, {
        compactionCount: 2,
        freedTokens: 190_000,
      });
    }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  it.effect(
    "branch pull request lookup reads unarchived threads with a branch",
    () => branchPullRequestThreadsReadUnarchivedBranches,
  );

  it.effect("looks up a thread's last provider error through its own session bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { minutes: 1 });
      const projectId = ProjectId.make("project:projection-session-error-lookup");
      const attachErroredSession = Effect.fnUntraced(function* (
        name: string,
        lastError: string,
        updatedAt: DateTime.Utc,
      ) {
        const threadId = ThreadId.make(`thread:projection-session-error-lookup:${name}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: name,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:session`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: updatedAt,
          payload: {
            id: ProviderSessionId.make(`provider-session:projection-session-error-lookup:${name}`),
            driver,
            providerInstanceId,
            status: "error",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: updatedAt,
            updatedAt,
            lastError,
          },
        });
        return threadId;
      });

      const failure = {
        class: "usage_limit" as const,
        message: "Plan limit reached.",
        resetAt: "2099-01-01T00:00:00.000Z",
        code: "usageLimitExceeded",
        retryable: null,
      };
      const threadId = yield* attachErroredSession("own", failure.message, now);
      const runId = RunId.make("run:projection-session-error-lookup:own");
      const rootNodeId = NodeId.make("node:projection-session-error-lookup:own");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:run"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-session-error-lookup:own"),
          rootNodeId,
          activeAttemptId: null,
          status: "failed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("projection-session-error-lookup:own:error"),
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Usage limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure,
        },
      });
      for (let index = 0; index < 24; index++) {
        yield* attachErroredSession(`other-${index}`, "other session failed", later);
      }

      const { statements, tracer } = traceSqlStatements();
      const shell = yield* projectionStore.getShellSnapshot().pipe(Effect.withTracer(tracer));
      assert.equal(
        shell.threads.find((thread) => thread.id === threadId)?.lastError,
        failure.message,
      );
      const candidates = yield* projectionStore
        .getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })
        .pipe(Effect.withTracer(tracer));
      const candidate = candidates.find((row) => row.id === threadId);
      assert.isDefined(candidate);
      assert.include(candidate, {
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: failure.resetAt,
        latestRunId: runId,
      });

      for (const marker of ["AS blocking_failure_payload_json", "AS failure_payload_json"]) {
        const statement = statements.find((query) => query.includes(marker));
        assert.isDefined(statement, marker);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        if (marker === "AS failure_payload_json") {
          assert.isTrue(
            plan.some((detail) =>
              detail.includes("orchestration_v2_projection_turn_items_usage_limit_idx"),
            ),
            plan.join("\n"),
          );
          const latestLookup = plan.findIndex((detail) => detail.startsWith("SEARCH latest "));
          assert.isAtLeast(latestLookup, 0);
          assert.include(plan[latestLookup], "orchestration_v2_runs_latest_executed_idx");
          assert.notInclude(plan[latestLookup + 1], "USE TEMP B-TREE FOR ORDER BY");
        }
        const bindingLookup = plan.findIndex((detail) => detail.startsWith("SEARCH binding "));
        const sessionLookup = plan.findIndex((detail) => detail.startsWith("SEARCH session "));
        assert.isAtLeast(bindingLookup, 0, marker);
        assert.include(
          plan[bindingLookup],
          "orchestration_v2_projection_provider_session_bindings_thread_idx (thread_id=?)",
        );
        assert.isAbove(sessionLookup, bindingLookup, marker);
        assert.include(plan[sessionLookup], "(provider_session_id=?)");
        const errorLookups = plan.filter(
          (detail) =>
            /^SEARCH (?:item|error) /.test(detail) && !detail.includes("(turn_item_id=?)"),
        );
        assert.lengthOf(errorLookups, marker.includes("blocking") ? 2 : 1, marker);
        for (const errorLookup of errorLookups) {
          assert.include(errorLookup, "turn_items_failed_error_idx");
          assert.include(errorLookup, "(thread_id=? AND run_id=? AND node_id=?)");
        }
      }
    }),
  );
});

it.effect("background and snapshot reads complete while the writer holds uncommitted changes", () =>
  withReaderStore(
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("reader-routing");
      const original = yield* store.getThread(threadId);
      const run = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
      const node = {
        id: run.rootNodeId!,
        threadId,
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        parentNodeId: null,
        kind: "root_turn" as const,
        status: "completed" as const,
        countsForRun: true,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: original.createdAt,
        completedAt: original.createdAt,
      };
      yield* store.apply({
        id: EventId.make("event:reader-routing:node"),
        type: "node.updated",
        threadId,
        runId: run.id,
        nodeId: node.id,
        driver,
        occurredAt: original.createdAt,
        payload: node,
      });
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          sql`UPDATE orchestration_v2_projection_threads
              SET payload_json = json_set(payload_json, '$.title', 'uncommitted')
              WHERE thread_id = ${threadId}`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        ),
      );
      yield* Deferred.await(held);
      assert.isTrue(yield* store.isNodeStored(node));
      assert.isUndefined(yield* store.getSubagentByChildThread(threadId));
      const snapshot = yield* store.getThreadSnapshot(threadId);
      assert.equal(snapshot.projection.runs[0]?.id, run.id);
      assert.equal(snapshot.projection.thread.title, original.title);
      assert.equal(
        (yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 })).projection.thread.title,
        original.title,
      );
      assert.equal((yield* store.getSettlementCandidates(threadId))[0]?.id, threadId);
      assert.deepEqual(
        yield* store.getLimitRecoveryCandidates({
          now: original.createdAt,
          autoResume: true,
          snooze: true,
        }),
        [],
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.equal((yield* store.getThread(threadId)).title, "uncommitted");
    }),
  ),
);

it.effect("node equality returns only a scalar and follows committed updates and rollbacks", () =>
  withReaderStore(
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const node = {
        id: NodeId.make("node:scalar-equality"),
        threadId: ThreadId.make("thread:scalar-equality"),
        runId: null,
        rootNodeId: NodeId.make("node:scalar-equality"),
        parentNodeId: null,
        kind: "root_turn" as const,
        status: "running" as const,
        countsForRun: true,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      assert.isFalse(yield* store.isNodeStored(node));
      yield* store.apply({
        id: EventId.make("event:scalar-equality"),
        type: "node.updated",
        threadId: node.threadId,
        occurredAt: now,
        payload: node,
      });
      const { statements, tracer } = traceSqlStatements();
      assert.isTrue(yield* store.isNodeStored({ ...node }).pipe(Effect.withTracer(tracer)));
      assert.lengthOf(statements, 1);
      assert.match(statements[0]!, /SELECT\s+EXISTS/);
      assert.notMatch(statements[0]!, /SELECT payload_json/);
      assert.isFalse(yield* store.isNodeStored({ ...node, countsForRun: false }));
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE orchestration_v2_projection_nodes
            SET payload_json = json_set(payload_json, '$.status', 'completed')
            WHERE node_id = ${node.id}`;
            assert.isFalse(yield* store.isNodeStored(node));
            assert.isTrue(yield* store.isNodeStored({ ...node, status: "completed" }));
            return yield* Effect.fail("rollback" as const);
          }),
        )
        .pipe(Effect.ignore);
      assert.isTrue(yield* store.isNodeStored(node));
      yield* sql`DELETE FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}`;
      assert.isFalse(yield* store.isNodeStored(node));
    }),
  ),
);

it.effect("projection reads inside a command transaction see its uncommitted changes", () =>
  withReaderStore(
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("writer-routing");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE orchestration_v2_projection_threads
              SET payload_json = json_set(payload_json, '$.title', 'own write', '$.branch', 'own branch')
              WHERE thread_id = ${threadId}`;
          assert.equal((yield* store.getThread(threadId)).title, "own write");
          assert.equal(
            (yield* store.getThreadRecords(threadId, ["runs"])).thread.title,
            "own write",
          );
          assert.equal((yield* store.getSettlementCandidates(threadId))[0]?.branch, "own branch");
        }),
      );
    }),
  ),
);

it.effect(
  "canonical and settlement payload decoding fails after their snapshot transaction ends",
  () =>
    withReaderStore(
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("decode-after-snapshot");
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_remove(payload_json, '$.title') WHERE thread_id = ${threadId}`;
        for (const read of [
          store.getThreadRecords(threadId, ["runs"]).pipe(Effect.asVoid),
          store.getSettlementCandidates(threadId).pipe(Effect.asVoid),
        ]) {
          const transactions: Array<boolean> = [];
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                if (span.name === "sql.transaction") transactions.push(Exit.isSuccess(exit));
              };
              return span;
            },
          });
          const result = yield* read.pipe(
            Effect.withTracer(tracer),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(result));
          assert.deepEqual(transactions, [true]);
        }
      }),
    ),
);

it.effect("reads pending shell turn items through the partial pending index", () =>
  Effect.gen(function* () {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const { projectId } = yield* assertProjectScopedShells("sql-shell-pending-index");
    const { statements, tracer } = traceSqlStatements();
    yield* projectionStore
      .getShellSnapshot({ projectId, location: "active" })
      .pipe(Effect.withTracer(tracer));

    const pendingQuery = statements.find((statement) =>
      statement.includes("owning_provider_instance_id"),
    );
    assert.isDefined(pendingQuery);
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${pendingQuery}`,
    );
    assert.isTrue(
      plan.some(({ detail }) =>
        detail.includes("orchestration_v2_projection_turn_items_shell_pending_idx"),
      ),
    );
    assert.isFalse(
      plan.some(({ detail }) =>
        detail.includes("orchestration_v2_projection_turn_items_thread_type_idx"),
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);
