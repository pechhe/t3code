import {
  SecretsListInput,
  SecretsListResult,
  SecretIdInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { McpSchema, Tool } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import type { OrchestratorToolkit } from "./tools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
];

export const SearchSecretsTool = Tool.make("search_secrets", {
  description:
    "Find Bitwarden secrets on this environment. Optional query filters key names; omit it to list. Returns bounded metadata and IDs, never values or notes. Pass an ID to request_secret with storage bws to reuse it. Browser login keys are only usable through the saved-browser-login binding.",
  parameters: SecretsListInput,
  success: SecretsListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const DeleteSecretTool = Tool.make("delete_secret", {
  description:
    "Delete one Bitwarden entry by ID only on the user's explicit instruction. Requires full-access/default mode. This can break other consumers; it does not revoke the key at its issuing service or erase copies already delivered. Never delete saved credentials as task cleanup.",
  parameters: SecretIdInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
}).annotate(Tool.Destructive, true);

export const savedSecretHandlers = {
  search_secrets: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.searchSecrets(scope, input);
    }),
  ),
  delete_secret: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteSecret(scope, input);
    }),
  ),
} satisfies Pick<
  McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>,
  "search_secrets" | "delete_secret"
>;
