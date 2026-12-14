import {
  DEFAULT_AGENT_BROWSER_BACKENDS,
  isLeafAgentTask,
  isReadOnlyTask,
  sessionEndpointKey,
  type OrchestrationV2AppThread,
  type ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { grantsBoundedBrowser, isManagedBrowserTask } from "../mcp/ManagedBrowserAccess.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import type { McpCredentialRequest } from "../mcp/McpSessionRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { findSlipJayProject } from "../vcs/SlipJayProject.ts";
import { isDefinitelyNonGit } from "./nonGitCwd.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";

// The thread alone decides the endpoint class. Unreadable settings must never widen a reader.
export const taskAccess = (
  thread: OrchestrationV2AppThread | undefined,
  settings?: Pick<
    ServerSettings,
    "agentBrowserBackends" | "enableAgentBrowserAccess" | "phiBrowserSkillDirectory"
  >,
  unresolvedOverride = false,
) => {
  const leaf = isLeafAgentTask(thread?.agentTask) ? thread?.agentTask : undefined;
  const selected = thread?.agentTask?.browser ?? { backend: "integrated" as const };
  const managed = settings !== undefined && isManagedBrowserTask(thread?.agentTask);
  const backends = settings?.agentBrowserBackends ?? DEFAULT_AGENT_BROWSER_BACKENDS;
  return {
    toolProfile: leaf?.toolProfile,
    agentRole: leaf?.role,
    delegated: leaf !== undefined,
    readOnly: thread === undefined || isReadOnlyTask(thread.agentTask),
    managed,
    selected,
    backendEnabled: !managed || backends.enabled.includes(selected.backend),
    browserBackends: managed
      ? { enabled: [selected.backend], default: selected.backend }
      : backends,
    phiBrowserSkillDirectory: settings?.phiBrowserSkillDirectory,
    boundedBrowser:
      thread !== undefined &&
      settings !== undefined &&
      grantsBoundedBrowser(thread, settings, unresolvedOverride),
  };
};

export const makeSessionAccess = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStoreV2;
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Effect.serviceOption(Path.Path);
  const processes = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const isSlipJayThread = Effect.fn("ProviderSessionManagerV2.isSlipJayThread")(
    function* (threadId: ThreadId) {
      if (Option.isNone(projectService) || Option.isNone(path) || Option.isNone(processes))
        return false;
      const thread = yield* projectionStore.getThreadShell(threadId);
      if (thread === null) return false;
      const project = yield* projectService.value.getById(thread.projectId);
      return (
        Option.isSome(project) &&
        (yield* findSlipJayProject(project.value.workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path.value),
          Effect.provideService(ProcessRunner.ProcessRunner, processes.value),
        )) !== null
      );
    },
    Effect.orElseSucceed(() => false),
  );
  // Decided when the thread's credential is issued; a live credential keeps its answer.
  const isNonGitCwd = (cwd: string | undefined) =>
    cwd === undefined || Option.isNone(path)
      ? Effect.succeed(false)
      : isDefinitelyNonGit(cwd).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path.value),
        );

  return Effect.fn("ProviderSessionAccess.credential")(function* (
    threadId: ThreadId,
    access: { readonly task: ReturnType<typeof taskAccess>; readonly browser: boolean },
  ) {
    const slipJay = yield* isSlipJayThread(threadId);
    const {
      toolProfile,
      agentRole,
      readOnly,
      delegated,
      managed,
      selected,
      backendEnabled,
      boundedBrowser,
      browserBackends,
      phiBrowserSkillDirectory,
    } = access.task;
    const browserToolsAvailable = access.browser && backendEnabled;
    if (managed && !browserToolsAvailable && !boundedBrowser) return undefined;
    const managedBrowser = managed && browserToolsAvailable;
    return {
      toolProfile,
      readOnly,
      browserToolsAvailable,
      matches: (resolved: McpThreadInvocationScope) =>
        resolved.slipJay === slipJay &&
        resolved.endpointKey === sessionEndpointKey({ toolProfile, agentRole, readOnly }) &&
        resolved.toolProfile === toolProfile &&
        resolved.agentRole === agentRole &&
        (resolved.boundedBrowser === true) === boundedBrowser &&
        (resolved.managedBrowser === true) === managedBrowser &&
        resolved.capabilities.has("preview") === browserToolsAvailable,
      issue: Effect.fn("ProviderSessionAccess.issue")(function* (cwd: string | undefined) {
        const nonGit = slipJay || delegated ? false : yield* isNonGitCwd(cwd);
        return {
          slipJay,
          browserToolsAvailable,
          browserBackends,
          ...(nonGit ? { nonGit: true } : {}),
          ...(toolProfile === undefined ? {} : { toolProfile }),
          ...(agentRole === undefined ? {} : { agentRole }),
          ...(readOnly ? { readOnly: true } : {}),
          ...(delegated ? { delegated: true } : {}),
          ...(boundedBrowser ? { boundedBrowser: true } : {}),
          ...(managedBrowser ? { managedBrowser: true, taskBrowser: selected } : {}),
          ...(phiBrowserSkillDirectory === undefined ? {} : { phiBrowserSkillDirectory }),
        } satisfies Omit<McpCredentialRequest, "threadId" | "providerInstanceId">;
      }),
    };
  });
});
