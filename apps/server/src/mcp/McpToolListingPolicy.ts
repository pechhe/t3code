import { isPullRequestTool, READ_ONLY_TOOLS, toolFamily } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { McpSchema, type Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const listsInScope = (name: string, scope: McpInvocationContext.McpInvocationScope | undefined) => {
  if (scope?.thread === undefined) return true;
  if (isPullRequestTool(name) && scope.slipJay === true) return false;
  if (toolFamily(name) === "champions") return scope.champion === true;
  return (
    name !== "t3_background_wait" ||
    scope.providerDriver === "claudeAgent" ||
    scope.providerDriver === "opencode"
  );
};

/**
 * Keeps a tool off a read-only agent's list unless the closed read-only list names it. The server
 * checks this on every call too, before the routing that sends a call to a linked environment.
 */
export const listedForReadOnly = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.entries(toolkit.tools).map(([name, tool]) => {
      const enabled = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
      return tool.annotate(McpSchema.EnabledWhen, (client) => {
        const fiber = Fiber.getCurrent();
        const scope =
          fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
        return (
          listsInScope(name, scope) &&
          (scope?.endpointKey !== "reader" || READ_ONLY_TOOLS.has(name)) &&
          (enabled === undefined || enabled(client))
        );
      });
    }),
  ) as unknown as Toolkit.Toolkit<Tools>;
