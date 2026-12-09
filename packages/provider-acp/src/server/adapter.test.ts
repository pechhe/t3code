import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect } from "vite-plus/test";

import { applyPatch, parsePatch } from "diff";

import { acpMcpContext, acpToolCallDiffPatch, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

const self = { command: "/usr/bin/node", entrypoint: "/opt/t3/bin.mjs" };
const weave = {
  name: "weave",
  url: "http://127.0.0.1:43123/mcp/weave",
  authorizationHeader: "Bearer thread-weave-credential",
};
const bridgeEnv = (endpoint: string, authorization: string) => [
  { name: "ELECTRON_RUN_AS_NODE", value: "1" },
  { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
  { name: "T3_ACP_MCP_AUTHORIZATION", value: authorization },
];

describe("ACP MCP context", () => {
  it("bridges each agent server beside T3's own under its own name and credential", () => {
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment-acp-mcp"),
        threadId: ThreadId.make("thread-acp-mcp"),
        providerSessionId: "mcp-session-acp",
        providerInstanceId: ProviderInstanceId.make("grok"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer t3-credential",
        browserToolsAvailable: false,
      },
      self,
      true,
      [weave],
    );
    assert.deepEqual(
      context.servers.map((server) => ("env" in server ? [server.name, server.env] : [])),
      [
        ["t3-code", bridgeEnv("http://127.0.0.1:43123/mcp", "Bearer t3-credential")],
        ["weave", bridgeEnv(weave.url, weave.authorizationHeader)],
      ],
    );
    assert.deepEqual(context.acpServers, [
      { type: "acp", name: "t3-code", serverId: "t3-code" },
      { type: "acp", name: "weave", serverId: "weave" },
    ]);
    assert.deepEqual(context.httpServers, [
      {
        type: "http",
        name: "t3-code",
        url: "http://127.0.0.1:43123/mcp",
        headers: [{ name: "Authorization", value: "Bearer t3-credential" }],
      },
      {
        type: "http",
        name: "weave",
        url: weave.url,
        headers: [{ name: "Authorization", value: weave.authorizationHeader }],
      },
    ]);
    // The terminal fallback carries only T3's own credential.
    assert.equal(context.processEnvironment?.T3_ACP_MCP_AUTHORIZATION, "Bearer t3-credential");
  });

  it("gives the agent's shells its thread's browser-run credential, never its own bearer", () => {
    const withRuns = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment-acp-browser-run"),
        threadId: ThreadId.make("thread-acp-browser-run"),
        providerSessionId: "mcp-session-acp-browser-run",
        providerInstanceId: ProviderInstanceId.make("grok"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer t3-credential",
        browserToolsAvailable: true,
        browserRunEnvironment: {
          T3_BROWSER_RUN_URL: "http://127.0.0.1:43123/mcp/browser-run",
          T3_BROWSER_RUN_TOKEN: "browser-run-token",
        },
      },
      self,
      true,
    );
    assert.equal(withRuns.processEnvironment?.T3CODE_THREAD_ID, "thread-acp-browser-run");
    assert.equal(
      withRuns.processEnvironment?.T3_BROWSER_RUN_URL,
      "http://127.0.0.1:43123/mcp/browser-run",
    );
    assert.equal(withRuns.processEnvironment?.T3_BROWSER_RUN_TOKEN, "browser-run-token");

    const withoutRuns = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment-acp-browser-run"),
        threadId: ThreadId.make("thread-acp-browser-run"),
        providerSessionId: "mcp-session-acp-browser-run",
        providerInstanceId: ProviderInstanceId.make("grok"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer t3-credential",
        browserToolsAvailable: true,
      },
      self,
      true,
    );
    assert.isUndefined(withoutRuns.processEnvironment?.T3_BROWSER_RUN_TOKEN);
  });

  it("bridges agent servers for a thread without a T3 session", () => {
    const context = acpMcpContext(undefined, self, false, [weave]);
    assert.deepEqual(
      context.servers.map((server) => server.name),
      ["weave"],
    );
    assert.deepEqual(context.bridgeServers, [
      { serverId: "weave", endpoint: weave.url, authorization: weave.authorizationHeader },
    ]);
    assert.isUndefined(context.processEnvironment);
  });

  it("propagates proxy tool exposure across stdio, ACP, and HTTP bridges for t3-code only", () => {
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment-acp-mcp"),
        threadId: ThreadId.make("thread-acp-mcp"),
        providerSessionId: "mcp-session-acp",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer t3-credential",
        browserToolsAvailable: false,
      },
      self,
      true,
      [weave],
      "proxy",
    );
    assert.deepEqual(
      context.servers.map((server) => ("env" in server ? [server.name, server.env] : [])),
      [
        [
          "t3-code",
          [
            ...bridgeEnv("http://127.0.0.1:43123/mcp", "Bearer t3-credential"),
            { name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" },
          ],
        ],
        ["weave", bridgeEnv(weave.url, weave.authorizationHeader)],
      ],
    );
    assert.deepEqual(context.bridgeServers, [
      {
        serverId: "t3-code",
        endpoint: "http://127.0.0.1:43123/mcp",
        authorization: "Bearer t3-credential",
        toolExposure: "deferred-proxy",
      },
      { serverId: "weave", endpoint: weave.url, authorization: weave.authorizationHeader },
    ]);
    assert.deepEqual(context.httpServers, [
      {
        type: "http",
        name: "t3-code",
        url: "http://127.0.0.1:43123/mcp",
        headers: [
          { name: "Authorization", value: "Bearer t3-credential" },
          { name: "t3-tool-exposure", value: "deferred-proxy" },
        ],
      },
      {
        type: "http",
        name: "weave",
        url: weave.url,
        headers: [{ name: "Authorization", value: weave.authorizationHeader }],
      },
    ]);
  });
});

describe("ACP v1 diff fallback", () => {
  it.each(["folder/file.txt", "folder/a file.txt", 'folder/"quoted".txt', "folder/ñ.txt"])(
    "preserves the target path and applies the change for %s",
    (path) => {
      const patch = acpToolCallDiffPatch([
        { type: "diff", path, oldText: "before\n", newText: "after\n" },
      ]);
      if (patch === undefined) return assert.fail("The ACP edit did not produce a patch");
      const parsed = parsePatch(patch);
      assert.lengthOf(parsed, 1);
      assert.equal(parsed[0]?.oldFileName, path);
      assert.equal(parsed[0]?.newFileName, path);
      assert.equal(applyPatch("before\n", patch), "after\n");
    },
  );
});

describe("ACP user MCP servers", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
