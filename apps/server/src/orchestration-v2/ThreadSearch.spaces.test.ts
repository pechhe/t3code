import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

// Fork: sidebar-separate-spaces. A space's search scopes message hits to its projects on the
// server, so another space's stronger hits never use up the limit.

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (threadId: ThreadId, projectId: ProjectId): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant",
  text: string,
  options: { readonly minute?: number } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

it.layer(layerTest)("ThreadSearch in separate spaces", (it) => {
  it.effect("scopes message hits to the listed projects before the limit", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const coding = ProjectId.make("project:scope-coding");
      const home = ProjectId.make("project:scope-home");
      yield* createProject(coding);
      yield* createProject(home);
      const strong = Array.from({ length: 3 }, (_, index) =>
        ThreadId.make(`thread:scope-strong-${index}`),
      );
      const weak = ThreadId.make("thread:scope-weak");
      yield* Effect.forEach(
        [
          ...strong.flatMap((threadId, index) => [
            thread(threadId, coding),
            message(threadId, `scope-strong-${index}`, "user", "plover nesting", { minute: 5 }),
          ]),
          thread(weak, home),
          message(weak, "scope-weak", "assistant", "the ploverish errand", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const ids = (input: Parameters<typeof search.search>[0]) =>
        search.search(input).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      // Unscoped, the stronger hits in another project fill the limit.
      assert.notInclude(yield* ids({ query: "plover", limit: 3 }), weak);
      assert.deepEqual(yield* ids({ query: "plover", limit: 3, projectIds: [home] }), [weak]);
      assert.deepEqual(yield* ids({ query: "plover", projectIds: [] }), []);

      // The client search passes its projects on to message search.
      const scoped = yield* ThreadSearch.searchThreadsWithOlderSettledRows({
        request: { query: "plover", limit: 3, projectIds: [home] },
        search: search.search,
        searchOlderSettled: () => Effect.succeed([]),
        sql: yield* SqlClient.SqlClient,
        readThreads: () => Effect.succeed(Effect.die("unused")),
        latestSequence: Effect.succeed(0),
      });
      assert.deepEqual(
        scoped.matches.map((match) => match.threadId),
        [weak],
      );
    }),
  );
});
