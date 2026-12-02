// @effect-diagnostics nodeBuiltinImport:off -- resolve Pi's host-native config directory.
import type { ProviderDriverKind } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as NodePath from "node:path";

export function piWebConfigDirectory(
  environment: NodeJS.ProcessEnv,
  cwd: string | undefined,
  hostHome: string,
  platform: NodeJS.Platform,
) {
  const home = (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return NodePath.join(home, ".pi", "agent");
  const expanded = expandHomePath(configured, home);
  return cwd === undefined ? expanded : NodePath.resolve(cwd, expanded);
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const parseConfig = (text: string | null | undefined) => {
  try {
    return text == null ? undefined : record(JSON.parse(text.replace(/^\uFEFF/, "")));
  } catch {
    return undefined;
  }
};

export const usesT3WebFetchTools = Effect.fn("usesT3WebFetchTools")(function* (
  webResearchTools: boolean,
  providerDriver: ProviderDriverKind | undefined,
  instanceEnvironment: NodeJS.ProcessEnv | undefined,
  cwd: string | undefined,
  // Missing files yield undefined; unreadable files yield null and cannot establish provenance.
  readConfig: (path: string) => Effect.Effect<string | null | undefined>,
) {
  if (!webResearchTools || providerDriver !== "pi") return webResearchTools;
  const environment = instanceEnvironment ?? (yield* HostProcess.Environment);
  const agentDir = piWebConfigDirectory(
    environment,
    cwd,
    yield* HostProcess.HomeDirectory,
    yield* HostProcess.Platform,
  );
  const config = parseConfig(yield* readConfig(NodePath.join(agentDir, "mcp.json")));
  const donsetch = record(record(config?.mcpServers)?.donsetch);
  if (
    donsetch &&
    donsetch.enabled !== false &&
    ("url" in donsetch || "command" in donsetch || "type" in donsetch)
  ) {
    const projectText =
      cwd === undefined ? undefined : yield* readConfig(NodePath.join(cwd, ".pi", "mcp.json"));
    const project = parseConfig(projectText);
    const overridesDonsetch = Object.keys(record(project?.mcpServers) ?? {}).some(
      (name) => name.replace(/[^A-Za-z0-9_]/g, "_") === "donsetch",
    );
    if (!overridesDonsetch && (projectText === undefined || project !== undefined)) return false;
  }
  const settings = parseConfig(yield* readConfig(NodePath.join(agentDir, "settings.json")));
  const packages: unknown = settings?.packages;
  return (
    !Array.isArray(packages) ||
    !packages.some((entry: unknown) => {
      const source = typeof entry === "string" ? entry : record(entry)?.source;
      return typeof source === "string" && /^npm:donsetch(?:@|$)/.test(source);
    })
  );
});
