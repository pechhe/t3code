import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ThreadDirectory from "../../../peers/ThreadDirectory.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import type { ThreadToolkit } from "../thread/tools.ts";
// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const groupsHidden = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.threadGroups !== true,
);
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T) => thread;

const isPeer = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.client?.linked === true || scope.client?.access === "peer-threads";

const noRelay = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "A linked environment cannot use this machine's links to read threads.",
});

const localOnly = Effect.fn("threadDirectory.localOnly")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  target: string | undefined,
) {
  if (!isPeer(scope)) return false;
  if (target !== undefined && target !== "all" && target !== scope.environmentId)
    return yield* noRelay;
  return true;
});

export const directoryHandlers = {
  t3_thread_list: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      if (!scope.capabilities.has("orchestration"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This MCP credential does not grant orchestration capabilities.",
        });
      const fromPeer = yield* localOnly(scope, input.environmentId);
      if (
        input.environmentId !== undefined &&
        input.environmentId !== "all" &&
        input.environmentId !== scope.environmentId &&
        !fromPeer
      ) {
        const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
        const link = Option.isNone(links)
          ? Option.none()
          : yield* links.value.get(input.environmentId).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
        if (Option.isSome(link)) {
          const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
          if (Option.isSome(forwarding)) {
            const listed = yield* forwarding.value.call(
              scope,
              OrchestratorToolkit.tools.t3_thread_list,
              input.environmentId,
              input,
            );
            return (yield* groupsHidden)
              ? { ...listed, threads: listed.threads.map(withoutGroup) }
              : listed;
          }
        }
      }
      const directory = yield* ThreadDirectory.ThreadDirectory;
      const listed = yield* directory.listAcross({
        query: input,
        localId: scope.environmentId,
        fromPeer,
        local: service.listThreads(scope, input),
      });
      if (!(yield* groupsHidden)) return listed;
      return {
        ...listed,
        threads: listed.threads.map(withoutGroup),
        environments: listed.environments.map((answer) =>
          answer.page === null
            ? answer
            : {
                ...answer,
                page: { ...answer.page, threads: answer.page.threads.map(withoutGroup) },
              },
        ),
      };
    }),
  ),
  t3_thread_read: McpToolAccess.beforeForwarding(
    McpToolAccess.afterForwarding(
      McpToolAccess.readsHistory((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const directory = yield* ThreadDirectory.ThreadDirectory;
          const { environmentId, ...local } = input;
          return yield* directory.readAcross({
            environmentId,
            localId: scope.environmentId,
            fromPeer: isPeer(scope),
            arguments: local,
            local: service.readThread(scope, local),
          });
        }),
      ),
      (_input, _environmentId, read) =>
        Effect.map(groupsHidden, (hidden) =>
          hidden ? { ...read, thread: withoutGroup(read.thread) } : read,
        ),
    ),
    (params) =>
      Effect.gen(function* () {
        // A remote read is dispatched before the local handler runs.
        if (isPeer(yield* McpInvocationContext.McpInvocationContext)) return yield* noRelay;
        return params;
      }),
  ),
} satisfies Pick<
  McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>,
  "t3_thread_list" | "t3_thread_read"
>;

export const searchHandler = {
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* readCaller();
      const fromPeer = yield* localOnly(scope, input.environmentId);
      const directory = yield* ThreadDirectory.ThreadDirectory;
      return yield* directory.searchAcross({
        query: input,
        localId: scope.environmentId,
        fromPeer,
        local: Effect.gen(function* () {
          const { caller } = yield* readCaller();
          const { projectId: requested, environmentId: _environmentId, ...query } = input;
          // Like the other project tools, an omitted project means the caller's own; a client
          // outside a thread searches every project.
          const projectId = requested ?? caller?.projectId;
          const threadSearch = yield* ThreadSearch.ThreadSearch;
          const result = yield* threadSearch
            .searchThreads({ ...query, projectId })
            .pipe(Effect.mapError(unavailable));
          return {
            environmentId: scope.environmentId,
            currentThreadId: scope.thread?.threadId ?? null,
            matches: result.matches.map((match) => ({
              ...match,
              environmentId: scope.environmentId,
              link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
            })),
          };
        }),
      });
    }),
  ),
} satisfies Pick<McpToolAccess.Handlers<typeof ThreadToolkit.tools>, "t3_thread_search">;
