// @effect-diagnostics nodeBuiltinImport:off -- fixture paths use Pi's host-native path semantics.
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as NodePath from "node:path";
import { piWebConfigDirectory, usesT3WebFetchTools } from "./piWebFetch.ts";

it("uses the Pi agent directory override or the user's default directory", () => {
  expect(piWebConfigDirectory({}, undefined, "/home/fixture", "linux")).toBe(
    NodePath.join("/home/fixture", ".pi", "agent"),
  );
  expect(
    piWebConfigDirectory(
      { PI_CODING_AGENT_DIR: "~/custom-pi" },
      undefined,
      "/home/fixture",
      "linux",
    ),
  ).toBe(NodePath.join("/home/fixture", "custom-pi"));
  expect(
    piWebConfigDirectory(
      { PI_CODING_AGENT_DIR: "/custom-pi" },
      undefined,
      "/home/fixture",
      "linux",
    ),
  ).toBe("/custom-pi");
});

it.effect.each([
  { name: "HTTP server", server: { url: "http://fixture.invalid/mcp" }, expected: false },
  { name: "stdio server", server: { command: "donsetch" }, expected: false },
  { name: "typed server", server: { type: "http" }, expected: false },
  { name: "disabled server", server: { command: "donsetch", enabled: false }, expected: true },
  { name: "partial override", server: { enabled: true }, expected: true },
  {
    name: "project replaces the user server",
    server: { url: "http://fixture.invalid/mcp" },
    project: { url: "http://project.invalid/mcp" },
    expected: true,
  },
  {
    name: "project adjusts the user server",
    server: { url: "http://fixture.invalid/mcp" },
    project: { exposure: "direct" },
    expected: true,
  },
  {
    name: "unreadable project config",
    server: { url: "http://fixture.invalid/mcp" },
    projectUnreadable: true,
    expected: true,
  },
  {
    name: "legacy package also installed despite project override",
    server: { url: "http://fixture.invalid/mcp" },
    project: { enabled: false },
    packages: ["npm:donsetch"],
    expected: false,
  },
  { name: "legacy package", packages: ["npm:donsetch"], expected: false },
  {
    name: "versioned package object",
    packages: [{ source: "npm:donsetch@1.2.3" }],
    expected: false,
  },
  { name: "different package", packages: ["npm:donsetch-other"], expected: true },
  { name: "bad configs", mcpText: "{", settingsText: "[", expected: true },
  { name: "no configs", expected: true },
])("chooses T3 fetch for Pi: $name", (test) =>
  Effect.gen(function* () {
    const cwd = NodePath.resolve("/fixture/project");
    const agentDir = NodePath.resolve("/fixture/pi");
    const files: Record<string, string | null | undefined> = {
      [NodePath.join(cwd, ".pi", "mcp.json")]: test.projectUnreadable
        ? null
        : test.project && JSON.stringify({ mcpServers: { donsetch: test.project } }),
      [NodePath.join(agentDir, "mcp.json")]:
        test.mcpText ?? (test.server && JSON.stringify({ mcpServers: { donsetch: test.server } })),
      [NodePath.join(agentDir, "settings.json")]:
        test.settingsText ?? (test.packages && JSON.stringify({ packages: test.packages })),
    };
    const enabled = yield* usesT3WebFetchTools(
      true,
      ProviderDriverKind.make("pi"),
      { PI_CODING_AGENT_DIR: agentDir },
      cwd,
      (file) => Effect.succeed(files[file]),
    );
    expect(enabled).toBe(test.expected);
  }),
);

it.effect("uses the instance's agent directory rather than the server's", () =>
  Effect.gen(function* () {
    const instanceDir = NodePath.resolve("/fixture/instance-pi");
    const readConfig = (file: string) =>
      Effect.succeed(
        file === NodePath.join(instanceDir, "mcp.json")
          ? JSON.stringify({ mcpServers: { donsetch: { url: "http://fixture.invalid/mcp" } } })
          : undefined,
      );
    const pi = ProviderDriverKind.make("pi");
    expect(
      yield* usesT3WebFetchTools(
        true,
        pi,
        { PI_CODING_AGENT_DIR: instanceDir },
        undefined,
        readConfig,
      ),
    ).toBe(false);
    expect(yield* usesT3WebFetchTools(true, pi, undefined, undefined, readConfig)).toBe(true);
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      PI_CODING_AGENT_DIR: NodePath.resolve("/fixture/host-pi"),
    }),
  ),
);

it.effect.each([
  { web: false, driver: "pi" as const },
  { web: true, driver: "claude" as const },
  { web: true, driver: undefined },
])(
  "preserves the existing web capability without reading Pi config ($web, $driver)",
  ({ web, driver }) =>
    Effect.gen(function* () {
      const enabled = yield* usesT3WebFetchTools(
        web,
        driver === undefined ? undefined : ProviderDriverKind.make(driver),
        undefined,
        undefined,
        () => Effect.die("Unexpected Pi config read"),
      );
      expect(enabled).toBe(web);
    }),
);
