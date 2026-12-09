// @effect-diagnostics nodeBuiltinImport:off - CLI transport tests use temporary files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { AgentRolesInput, OrchestratorMcpTaskCancelInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as CliError from "effect/cli/CliError";
import * as Option from "effect/Option";

import {
  callAgentTool,
  decodeAgentRequest,
  readAgentRequest,
  resolveAgentCredentialsDirectory,
  toAgentCommandError,
} from "./agent.ts";

it.effect("reads agent request JSON from either a file path or stdin", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-cli-"));
    const requestPath = NodePath.join(directory, "request.json");
    NodeFS.writeFileSync(requestPath, '{"taskClass":"implementation"}');

    const fromFile = yield* readAgentRequest(
      requestPath,
      (path) => Effect.succeed(NodeFS.readFileSync(path, "utf8")),
      () => Effect.succeed("unused"),
    );
    const fromStdin = yield* readAgentRequest(
      "-",
      () => Effect.succeed("unused"),
      () => Effect.succeed('{"taskClass":"review"}'),
    );

    assert.equal(fromFile, '{"taskClass":"implementation"}');
    assert.equal(fromStdin, '{"taskClass":"review"}');
  }),
);

it.effect("rejects malformed request values with a safe message", () =>
  Effect.gen(function* () {
    const result = yield* Effect.result(
      decodeAgentRequest(AgentRolesInput, { secret: "must not appear" }),
    );
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.equal(result.failure.userMessage, "Request JSON does not match the command schema.");
      assert.notInclude(result.failure.userMessage, "must not appear");
    }
  }),
);

it.effect("validates and dispatches a request once, returning structured server data", () =>
  Effect.gen(function* () {
    const calls: Array<{
      endpoint: string;
      tool: string;
      args: Readonly<Record<string, unknown>>;
    }> = [];
    const client = {
      call: (endpoint: string, tool: string, args: Readonly<Record<string, unknown>>) =>
        Effect.sync(() => {
          calls.push({ endpoint, tool, args });
          return { taskId: "task-1", status: "cancel_requested" };
        }),
    };
    const request = { taskId: "task-1", reason: "The work is no longer needed." };

    const result = yield* callAgentTool(
      client,
      "https://t3.example",
      "task_cancel",
      OrchestratorMcpTaskCancelInput,
      request,
    );

    assert.deepEqual(result, { taskId: "task-1", status: "cancel_requested" });
    assert.deepEqual(calls, [
      {
        endpoint: "https://t3.example",
        tool: "task_cancel",
        args: request,
      },
    ]);
  }),
);

it.effect("rejects unsafe request values without exposing or dispatching them", () =>
  Effect.gen(function* () {
    let callCount = 0;
    const client = {
      call: () =>
        Effect.sync(() => {
          callCount += 1;
          return {};
        }),
    };
    const result = yield* Effect.result(
      callAgentTool(client, "https://t3.example", "task_cancel", OrchestratorMcpTaskCancelInput, {
        reason: 42,
        evidence: "private payload",
      }),
    );

    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.equal(result.failure._tag, "UserError");
      if (result.failure._tag === "UserError") {
        assert.equal(result.failure.userMessage, "Request JSON does not match the command schema.");
        assert.notInclude(result.failure.userMessage, "private payload");
      }
    }
    assert.equal(callCount, 0);
  }),
);

it("uses a separate default agent credential directory and honors an explicit directory", () => {
  assert.equal(
    resolveAgentCredentialsDirectory(Option.none(), "/home/person"),
    "/home/person/.t3/agent-clients",
  );
  assert.equal(
    resolveAgentCredentialsDirectory(Option.some("/tmp/isolated-agent-creds"), "/home/person"),
    "/tmp/isolated-agent-creds",
  );
});

it("keeps request errors visible and hides unexpected failure detail behind a credential hint", () => {
  const request = new CliError.UserError({
    cause: "read",
    userMessage: "Could not read request JSON.",
  });
  assert.strictEqual(toAgentCommandError(request), request);
  const unexpected = toAgentCommandError(new Error("secret-token-value"));
  assert.equal(
    unexpected.userMessage,
    "T3 agent command failed. Check the endpoint and local credentials.",
  );
  assert.notInclude(unexpected.userMessage, "secret-token-value");
});
