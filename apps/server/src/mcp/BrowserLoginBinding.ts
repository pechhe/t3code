import { OrchestratorMcpFailure, type PreviewTabId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ServerBrowserTaskApi } from "../preview/ServerBrowserTaskOperations.ts";
import type { Login } from "../secrets/BrowserLogins.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { hostAssignmentKey } from "./PreviewAutomationBroker.ts";

/** After lane authorization and credential lookup. Only the host gets the value. */
export const bindBrowserLogin = (
  browser: ServerBrowserTaskApi,
  scope: McpThreadInvocationScope,
  tabId: PreviewTabId,
  login: Login,
) => {
  const owner = {
    threadId: scope.thread.threadId,
    tabId,
    agentSessionId: hostAssignmentKey(scope),
  };
  return browser
    .holdTaskLogin({ ...owner, key: login.key, value: login.value, origins: login.origins })
    .pipe(
      Effect.mapError(
        ({ message }) => new OrchestratorMcpFailure({ code: "capability_denied", message }),
      ),
      Effect.as(owner),
    );
};
