import { piChildInstructionsFor } from "./piT3Extension.ts";

import { assert, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import {
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  T3_PI_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";
import {
  PI_T3_EXTENSION_SOURCE,
  T3_PI_READ_ONLY_SHELL_ENV,
  T3_PI_INSTRUCTIONS_ENV,
  T3_PI_AGENT_ROLE_ENV,
  T3_PI_AGENT_CONFIG_ROOT_ENV,
} from "./piT3Extension.ts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as NodePath from "effect/Path";
import * as NodeFS from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  buildPiRpcLaunch,
  materializePiT3McpExtension,
  resolvePiLaunchArgs,
  PI_SUBAGENT_CHILD_ENV,
} from "./mcpInjection.ts";

const threadId = ThreadId.make("thread-pi-t3-mcp");

const mcpSession = {
  environmentId: EnvironmentId.make("environment-pi-t3-mcp"),
  threadId,
  providerSessionId: "mcp-session-pi",
  providerInstanceId: ProviderInstanceId.make("pi"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-pi-token",
  browserToolsAvailable: true,
};

describe("pi T3 MCP injection", () => {
  it.each([
    { role: "scout", current: "scout" },
    { role: "lead", current: "lead" },
    { role: "implementation-worker", current: "implementer" },
  ])(
    "passes the current $role role and policy root without inheriting parent instructions",
    ({ role, current }) => {
      const launch = buildPiRpcLaunch({
        launchArgs: [],
        environment: {
          T3_PI_INSTRUCTIONS: "stale",
          T3_PI_AGENT_ROLE: "stale",
          T3_PI_AGENT_CONFIG_ROOT: "stale",
        },
        mcpSession: {
          ...mcpSession,
          delegated: true,
          delegatedRole: role as never,
          agentConfigRoot: "/config",
        },
        extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      });
      assert.equal(launch.env[T3_PI_AGENT_ROLE_ENV], current);
      const listed = buildPiRpcLaunch({
        launchArgs: [],
        environment: {},
        mcpSession: { ...mcpSession, delegated: true, delegatedRole: role as never },
        extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
        readOnlyTools: true,
      });
      const allowed = listed.args[listed.args.indexOf("--tools") + 1]!.split(",");
      for (const tool of [
        "google_search",
        "read_url_content",
        "web_search",
        "web_fetch",
        "web_crawl",
        "web_screenshot",
        "mcp__donsetch__web_search",
        "mcp__donsetch__web_fetch",
        "mcp__donsetch__web_crawl",
        "mcp__donsetch__web_screenshot",
      ]) {
        assert.equal(allowed.includes(tool), current === "scout", tool);
      }
      assert.equal(launch.env[T3_PI_AGENT_CONFIG_ROOT_ENV], "/config");
      assert.notEqual(launch.env[T3_PI_INSTRUCTIONS_ENV], "stale");
      const standalone = buildPiRpcLaunch({
        launchArgs: [],
        environment: launch.env,
        mcpSession: undefined,
        extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      });
      assert.isUndefined(standalone.env[T3_PI_AGENT_ROLE_ENV]);
      assert.isUndefined(standalone.env[T3_PI_AGENT_CONFIG_ROOT_ENV]);
      assert.isUndefined(standalone.env[T3_PI_INSTRUCTIONS_ENV]);
    },
  );
  it("passes the thread's browser-run credential to the Pi process and drops an inherited one", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        T3_BROWSER_RUN_URL: "http://127.0.0.1:9999/stale",
        T3_BROWSER_RUN_TOKEN: "stale-token",
      },
      mcpSession: {
        ...mcpSession,
        browserRunEnvironment: {
          T3_BROWSER_RUN_URL: "http://127.0.0.1:43123/mcp/browser-run",
          T3_BROWSER_RUN_TOKEN: "browser-run-token",
        },
      },
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
    });
    // Pi's bash tool inherits these, so `t3 browser run` acts as this thread.
    assert.equal(launch.env.T3_BROWSER_RUN_URL, "http://127.0.0.1:43123/mcp/browser-run");
    assert.equal(launch.env.T3_BROWSER_RUN_TOKEN, "browser-run-token");

    const withoutRuns = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        T3_BROWSER_RUN_URL: "http://127.0.0.1:9999/stale",
        T3_BROWSER_RUN_TOKEN: "stale-token",
      },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
    });
    assert.isUndefined(withoutRuns.env.T3_BROWSER_RUN_URL);
    assert.isUndefined(withoutRuns.env.T3_BROWSER_RUN_TOKEN);
  });
  it("always adds the permission bridge and configures MCP when available", () => {
    const resolvedArgs = resolvePiLaunchArgs(
      "--extension=/home/user/.pi/agent/extensions/demo.ts --session-dir=/tmp/pi-sessions --provider=anthropic --model=claude-sonnet --tools='' --name=-review --extension-flag=kept",
    );
    assert.isTrue(resolvedArgs.ok);
    if (!resolvedArgs.ok) return;
    const launch = buildPiRpcLaunch({
      launchArgs: resolvedArgs.args,
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "approval-required",
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--extension",
      "/home/user/.pi/agent/extensions/demo.ts",
      "--session-dir",
      "/tmp/pi-sessions",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "--tools",
      "",
      "--name",
      "-review",
      "--extension-flag=kept",
      "--exclude-tools",
      "generate_image",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.notInclude(launch.args, "--no-extensions");
    assert.equal(launch.env[T3_MCP_URL_ENV], "http://127.0.0.1:43123/mcp");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-pi-token");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(launch.env[T3_PI_MCP_EXTENSION_PATH_ENV], "/tmp/cache/pi-t3-mcp-extension.ts");

    const permissionOnly = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [T3_MCP_URL_ENV]: "http://127.0.0.1:9999/stale",
        [T3_MCP_BEARER_ENV]: "stale-token",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: "/stale/extension.ts",
      },
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "auto-accept-edits",
    });
    assert.deepEqual(permissionOnly.args, [
      "--mode",
      "rpc",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.isUndefined(permissionOnly.env[T3_MCP_URL_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BEARER_ENV]);
    assert.equal(permissionOnly.env[T3_PI_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(
      permissionOnly.env[T3_PI_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/pi-t3-mcp-extension.ts",
    );
  });

  it.each([
    { role: "reviewer", readOnlyTools: true, readOnlyShell: true, shell: true },
    { role: "advisor", readOnlyTools: true, readOnlyShell: true, shell: true },
    { role: "browser", readOnlyTools: true, readOnlyShell: false, shell: false },
    { role: "scout", readOnlyTools: true, readOnlyShell: true, shell: true },
    { role: "editor", readOnlyTools: false, readOnlyShell: false, shell: false },
  ])(
    "gives only shell-bearing readers sandbox guidance and bash: $role",
    ({ readOnlyTools, readOnlyShell, shell }) => {
      const launch = buildPiRpcLaunch({
        launchArgs: [],
        environment: { [T3_PI_READ_ONLY_SHELL_ENV]: "stale", [PI_SUBAGENT_CHILD_ENV]: "stale" },
        mcpSession: { ...mcpSession, delegated: true },
        extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
        readOnlyTools,
        readOnlyShell,
      });
      assert.equal(launch.env[T3_PI_READ_ONLY_SHELL_ENV], shell ? "1" : undefined);
      assert.equal(launch.env[PI_SUBAGENT_CHILD_ENV], readOnlyTools ? "1" : undefined);
      assert.equal(
        launch.env[T3_PI_INSTRUCTIONS_ENV]?.includes("cannot change the assigned checkout"),
        shell,
      );
      if (readOnlyTools) {
        const allowed = launch.args[launch.args.indexOf("--tools") + 1]!.split(",");
        const excluded = launch.args[launch.args.indexOf("--exclude-tools") + 1]!.split(",");
        assert.include(allowed, "codemode");
        assert.include(allowed, "vcc_hybrid_recall");
        assert.notInclude(excluded, "codemode");
        assert.equal(allowed.includes("bash"), shell);
        assert.equal(excluded.includes("bash"), !shell);
        for (const tool of [
          "edit",
          "write",
          "powershell",
          "list_mcp_resources",
          "list_mcp_resource_templates",
          "read_mcp_resource",
        ]) {
          assert.include(excluded, tool);
          assert.notInclude(allowed, tool);
        }
      } else {
        assert.notInclude(launch.args, "--tools");
        assert.equal(launch.args[launch.args.indexOf("--exclude-tools") + 1], "generate_image");
      }
    },
  );

  it("withholds compaction recall without the T3 permission hook", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: {},
      mcpSession: undefined,
      extensionPath: undefined,
      readOnlyTools: true,
    });
    assert.notInclude(
      launch.args[launch.args.indexOf("--tools") + 1]!.split(","),
      "vcc_hybrid_recall",
    );
  });

  it("strips an inherited PI_SUBAGENT_CHILD from non-delegated sessions", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { [PI_SUBAGENT_CHILD_ENV]: "1" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      readOnlyTools: true,
    });
    assert.isUndefined(launch.env[PI_SUBAGENT_CHILD_ENV]);
  });

  it("forces tools and user extensions off for unattended text generation", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [
        "--tools",
        "read,write",
        "--extension",
        "/home/user/.pi/agent/extensions/demo.ts",
        "--extension=./second.ts",
        "--provider",
        "anthropic",
      ],
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      sessionPath: "/fake/persisted.jsonl",
      ephemeral: true,
      shortLived: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--provider",
      "anthropic",
      "--offline",
      "--no-extensions",
      "--no-tools",
    ]);
    const alreadyOffline = buildPiRpcLaunch({
      launchArgs: ["--offline"],
      environment: {},
      mcpSession: undefined,
      extensionPath: undefined,
      ephemeral: true,
      shortLived: true,
    });
    assert.deepEqual(alreadyOffline.args, ["--mode", "rpc", "--no-session", "--offline"]);
    assert.deepInclude(resolvePiLaunchArgs("--mode text"), {
      ok: false,
      message: "Pi launch argument '--mode' is controlled by T3 Code and cannot be overridden.",
    });
    assert.deepInclude(resolvePiLaunchArgs("--session old.jsonl"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("prompt pi immediately"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("--plan @instructions.md"), { ok: false });
  });

  it("rejects --provider without --model, which Pi 1.0 refuses at startup", () => {
    const rejection = {
      ok: false,
      message: "Pi launch argument '--provider' requires '--model'.",
    };
    assert.deepInclude(resolvePiLaunchArgs("--provider openrouter"), rejection);
    assert.deepInclude(resolvePiLaunchArgs("--provider=openrouter --models gpt-6"), rejection);
    assert.isTrue(resolvePiLaunchArgs("--provider openrouter --model=deepseek/v4").ok);
    assert.isTrue(resolvePiLaunchArgs("--model deepseek/v4").ok);
  });
});

describe("materializePiT3McpExtension", () => {
  // A pi launch concurrent with the materialize reads the extension file from
  // disk; a truncate-then-write exposes an empty or partial file mid-write and
  // the launch loads a broken extension.
  it.live("never exposes a torn extension file to a concurrent reader", () =>
    Effect.gen(function* () {
      const fs = yield* NodeFS.FileSystem;
      const path = yield* NodePath.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-atomic-" });
      const anomalies: Array<string> = [];
      const stopAfter = 120;
      const writer = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (let index = 0; index < stopAfter; index += 1) {
            yield* fs
              .remove(path.join(directory, "pi-t3-mcp-extension.ts"), { force: true })
              .pipe(Effect.ignore);
            yield* Effect.all(
              [materializePiT3McpExtension(directory), materializePiT3McpExtension(directory)],
              { concurrency: "unbounded" },
            );
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
      const reader = yield* Effect.forkChild(
        Effect.forever(
          Effect.gen(function* () {
            const text = yield* fs
              .readFileString(path.join(directory, "pi-t3-mcp-extension.ts"))
              .pipe(Effect.option);
            if (Option.isNone(text)) return; // Missing between writes: legitimate.
            // A read that SUCCEEDS must return the full extension: an empty or
            // partial read means the writer truncated the file mid-write.
            if (text.value.length === 0) {
              anomalies.push("empty: truncated mid-write");
            } else if (text.value.length !== PI_T3_EXTENSION_SOURCE.length) {
              anomalies.push(
                `partial: ${text.value.length} of ${PI_T3_EXTENSION_SOURCE.length} chars`,
              );
            }
          }),
        ),
      );
      yield* Fiber.join(writer);
      yield* Fiber.interrupt(reader);
      expect(anomalies).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it("keeps workspace delegation guidance only for helpers that may delegate", () => {
  const listing = { html: false, preview: false };
  assert.include(piChildInstructionsFor(listing), "workspaceAssignment");
  assert.notInclude(
    piChildInstructionsFor({ ...listing, canDelegate: false }),
    "workspaceAssignment",
  );
});
