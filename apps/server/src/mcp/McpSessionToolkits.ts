import { toolFamily, type ToolFamily } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type Tool, Toolkit } from "effect/ai";
import type { toolkitRegistration as registerToolkit } from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { DecisionToolkit } from "./toolkits/decisions/tools.ts";
import * as DecisionHandlers from "./toolkits/decisions/handlers.ts";
import { ChampionsToolkit } from "./toolkits/champions/tools.ts";
import * as ChampionsHandlers from "./toolkits/champions/handlers.ts";
import { WebToolkit } from "./toolkits/web/tools.ts";
import { ForgeToolkit } from "./toolkits/forge/tools.ts";
import * as ForgeHandlers from "./toolkits/forge/handlers.ts";
import * as WebHandlers from "./toolkits/web/handlers.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ThreadUpdateHandlers from "./toolkits/threadUpdate/handlers.ts";
import { ThreadUpdateToolkit } from "./toolkits/threadUpdate/tools.ts";
import * as TerminalHandlers from "./toolkits/terminal/handlers.ts";
import { TerminalToolkit } from "./toolkits/terminal/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";

export const makeSessionToolkits = <Html, Browser, Device, Attachment, Environment>(
  toolkitRegistration: typeof registerToolkit,
  registrations: {
    readonly html: () => Layer.Layer<never, never, Html>;
    readonly browser: Layer.Layer<never, never, Browser>;
    readonly device: () => Layer.Layer<never, never, Device>;
    readonly attachment: Layer.Layer<never, never, Attachment>;
    readonly environment: Layer.Layer<never, never, Environment>;
  },
) => {
  /**
   * Registers one session endpoint's share of a toolkit: only the tools whose
   * family the endpoint lists, with only their handlers. The full toolkit stays
   * available to the legacy endpoint and to tests.
   */
  const sessionToolkitRegistration = <
    Tools extends Record<string, Tool.Any>,
    EX = never,
    RX = never,
  >(
    toolkit: Toolkit.Toolkit<Tools>,
    handlers: McpToolAccess.Handlers<Tools> | Effect.Effect<McpToolAccess.Handlers<Tools>, EX, RX>,
    families: ReadonlySet<ToolFamily>,
    /** Names another registration on the same endpoint serves instead, such as a consolidated tool. */
    replaced: ReadonlySet<string> = new Set(),
  ) => {
    const entries = Object.entries(toolkit.tools).filter(
      ([name]) => families.has(toolFamily(name)) && !replaced.has(name),
    );
    if (entries.length === 0) return Layer.empty;
    const filtered = Toolkit.make(
      ...entries.map(([, tool]) => tool),
    ) as unknown as Toolkit.Toolkit<Tools>;
    const select = (all: McpToolAccess.Handlers<Tools>) =>
      Object.fromEntries(
        entries.map(([name]) => [name, (all as Record<string, unknown>)[name]]),
      ) as McpToolAccess.Handlers<Tools>;
    const layer = McpToolAccess.toLayer(
      filtered,
      Effect.isEffect(handlers) ? Effect.map(handlers, select) : select(handlers),
    ) as unknown as McpToolAccess.HandlersLayer<Tools, never, never>;
    return toolkitRegistration(filtered, layer);
  };

  /** Sessions get the consolidated `t3_thread_update` in place of upstream's (T3-853). */
  const layerSessionOrchestrator = (families: ReadonlySet<ToolFamily>) =>
    Layer.mergeAll(
      sessionToolkitRegistration(
        OrchestratorToolkit,
        OrchestratorHandlers.handlers,
        families,
        new Set(["t3_thread_update"]),
      ),
      families.has(toolFamily("t3_thread_update"))
        ? toolkitRegistration(ThreadUpdateToolkit, ThreadUpdateHandlers.layer)
        : Layer.empty,
    );

  const layerSessionThread = (families: ReadonlySet<ToolFamily>) =>
    sessionToolkitRegistration(ThreadToolkit, ThreadHandlers.handlers, families);

  const layerSessionProject = (families: ReadonlySet<ToolFamily>) =>
    sessionToolkitRegistration(ProjectToolkit, ProjectHandlers.handlers, families);

  /** An endpoint gets a toolkit's tools when the families match; an unmatched toolkit registers nothing. */
  const layerSessionWorktree = (families: ReadonlySet<ToolFamily>) =>
    sessionToolkitRegistration(WorktreeToolkit, WorktreeHandlers.handlers, families);

  /** The toolkits one endpoint serves, filtered by family. Exported for the endpoint test's registry. */
  return (families: ReadonlySet<ToolFamily>) =>
    Layer.mergeAll(
      families.has("decision")
        ? toolkitRegistration(DecisionToolkit, DecisionHandlers.layer)
        : Layer.empty,
      layerSessionOrchestrator(families),
      layerSessionThread(families),
      layerSessionProject(families),
      families.has("project")
        ? toolkitRegistration(ForgeToolkit, ForgeHandlers.layer)
        : Layer.empty,
      layerSessionWorktree(families),
      families.has("leaf") ? registrations.html() : Layer.empty,
      families.has("browser") ? registrations.browser : Layer.empty,
      families.has("device") ? registrations.device() : Layer.empty,
      families.has("web") ? toolkitRegistration(WebToolkit, WebHandlers.layer) : Layer.empty,
      families.has("workspace") ? registrations.attachment : Layer.empty,
      families.has("workspace") ? registrations.environment : Layer.empty,
      families.has("workspace")
        ? toolkitRegistration(TerminalToolkit, TerminalHandlers.layer)
        : Layer.empty,
      families.has("workspace")
        ? sessionToolkitRegistration(PullRequestsToolkit, PullRequestsHandlers.make, families).pipe(
            Layer.provide(PullRequestWatchService.layer),
          )
        : Layer.empty,
      sessionToolkitRegistration(ChampionsToolkit, ChampionsHandlers.handlers, families),
    );
};
