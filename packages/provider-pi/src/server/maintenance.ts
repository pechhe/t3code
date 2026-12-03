import { ProviderDriverKind } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  type ProviderComponentUpdate,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolutionContext,
  type ProviderMaintenanceResolverServices,
  resolveLatestNpmVersion,
  runProbe,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { piAgentDirectory } from "./compaction.ts";

const DRIVER_KIND = ProviderDriverKind.make("pi");
const PI_BOLT_PACKAGE = "pi-bolt";

// Pi-Bolt replaces itself only when its installer put it there; a package manager's copy
// updates through that package manager, and `update --all` then exits 1 after the packages.
const PI_BOLT_PACKAGE_MANAGED = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: PI_BOLT_PACKAGE,
  nativeUpdate: null,
});

const NODE_PI = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@earendil-works/pi-coding-agent",
  mise: { tool: "pi" },
  nativeUpdate: { args: ["update", "--self"] },
});

/** Pi-Bolt prints Pi's version first: `1.5.2 (Pi-Bolt 1.2.1, linux-x64, JIT off)`. */
export function parsePiBoltVersion(output: string): string | null {
  return output.match(/\(Pi-Bolt v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/)?.[1] ?? null;
}

const PiSettingsPackages = Schema.Struct({
  packages: Schema.optional(
    Schema.Array(Schema.Union([Schema.String, Schema.Struct({ source: Schema.String })])),
  ),
});
const decodePiSettingsPackages = Schema.decodeUnknownOption(
  Schema.fromJsonString(PiSettingsPackages),
);
const PackageVersion = Schema.Struct({ version: Schema.String });
const decodePackageVersion = Schema.decodeUnknownOption(Schema.fromJsonString(PackageVersion));

/** `npm:name` with no version; Pi pins exact versions and keeps ranges, so neither is offered. */
export function unversionedNpmPackageName(source: string): string | null {
  if (!source.startsWith("npm:")) return null;
  const spec = source.slice("npm:".length).trim();
  const versionAt = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return spec.length === 0 || versionAt >= 0 ? null : spec;
}

/** The user-scope npm packages Pi loads, as Pi's own startup check sees them. */
const readPiNpmPackageNames = Effect.fn("PiMaintenance.readPiNpmPackageNames")(function* (
  agentDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* fileSystem
    .readFileString(path.join(agentDir, "settings.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const packages = Option.match(decodePiSettingsPackages(settings), {
    onNone: () => [],
    onSome: (decoded) => decoded.packages ?? [],
  });
  return [
    ...new Set(
      packages.flatMap((entry) => {
        const name = unversionedNpmPackageName(typeof entry === "string" ? entry : entry.source);
        return name === null ? [] : [name];
      }),
    ),
  ];
});

const CHANGELOG_HEADING = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\]?/;
const CHANGELOG_ENTRY_MAX_CHARS = 160;
const CHANGELOG_NOTES_MAX_ENTRIES = 8;
const CHANGELOG_TIMEOUT_MS = 5_000;

/** An entry's lead or first sentence, without Markdown links or emphasis, cut to a line. */
function changelogEntrySummary(entry: string): string {
  const text = entry
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = text.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? text;
  // "Lean agent mode: it spawns…" names the change before the colon.
  const lead = sentence.match(/^(.{12,}?): /)?.[1];
  const summary = lead ?? sentence;
  return summary.length > CHANGELOG_ENTRY_MAX_CHARS
    ? `${summary.slice(0, CHANGELOG_ENTRY_MAX_CHARS - 1).trimEnd()}…`
    : summary;
}

/**
 * A short summary of the changelog entries after `currentVersion`, up to `latestVersion`, in
 * Pi's changelog format (`## [1.2.0]` or `## 1.2.0 - date`, `### Added`, `- entry`): one line
 * per entry, newest first. Null when no entry matches.
 */
export function changelogNotes(
  markdown: string,
  currentVersion: string,
  latestVersion: string,
): string | null {
  const entries: Array<{ section: string | null; text: string }> = [];
  let including = false;
  let section: string | null = null;
  let current: { section: string | null; text: string } | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(CHANGELOG_HEADING);
    if (line.startsWith("## ")) {
      including =
        heading?.[1] !== undefined &&
        compareSemverVersions(currentVersion, heading[1]) < 0 &&
        compareSemverVersions(heading[1], latestVersion) <= 0;
      section = null;
      current = null;
      continue;
    }
    if (!including) continue;
    if (line.startsWith("#")) {
      section = line.replace(/^#+\s*/, "").trim() || null;
      current = null;
    } else if (/^[-*]\s/.test(line)) {
      current = { section, text: line.slice(2) };
      entries.push(current);
    } else if (current && line.trim() !== "" && !/^\s*[-*]\s/.test(line)) {
      current.text += ` ${line.trim()}`;
    } else if (line.trim() === "") {
      current = null;
    }
  }
  if (entries.length === 0) return null;
  const lines = entries
    .slice(0, CHANGELOG_NOTES_MAX_ENTRIES)
    .map(({ section: name, text }) =>
      name ? `${name}: ${changelogEntrySummary(text)}` : changelogEntrySummary(text),
    );
  const more = entries.length - CHANGELOG_NOTES_MAX_ENTRIES;
  return [...lines, ...(more > 0 ? [`+${more} more`] : [])].join("\n");
}

/** The published package's `CHANGELOG.md`, read from its npm tarball through jsDelivr. */
const fetchChangelogNotes = Effect.fn("PiMaintenance.fetchChangelogNotes")(function* (
  name: string,
  currentVersion: string,
  latestVersion: string,
) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(
    `https://cdn.jsdelivr.net/npm/${name}@${encodeURIComponent(latestVersion)}/CHANGELOG.md`,
  );
  const response = yield* client.execute(request).pipe(
    Effect.flatMap((response) =>
      response.status === 404
        ? Effect.succeed("")
        : HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.text)),
    ),
    Effect.timeoutOption(CHANGELOG_TIMEOUT_MS),
  );
  // An empty answer is cached like a version: the package publishes no notes for this release.
  return Option.match(response, {
    onNone: () => null,
    onSome: (markdown) => changelogNotes(markdown, currentVersion, latestVersion) ?? "",
  });
});

const lookupChangelogNotes = Effect.fn("PiMaintenance.lookupChangelogNotes")(function* (
  name: string,
  currentVersion: string,
  latestVersion: string,
) {
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const notes = yield* latestVersions.cached(
    `pi-package-notes\0${name}\0${currentVersion}\0${latestVersion}`,
    fetchChangelogNotes(name, currentVersion, latestVersion).pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    ),
  );
  return notes === null || notes === "" ? null : notes;
});

const lookupPiPackageUpdates = (agentDir: string, packageNames: ReadonlyArray<string>) =>
  Effect.forEach(
    packageNames,
    Effect.fn("PiMaintenance.lookupPiPackageUpdate")(function* (name) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const manifestPath = path.join(agentDir, "npm", "node_modules", name, "package.json");
      // Pi installs a missing package on its next start; until then there is nothing to update.
      if (!(yield* fileSystem.exists(manifestPath).pipe(Effect.orElseSucceed(() => true)))) {
        return [];
      }
      const installed = yield* fileSystem
        .readFileString(manifestPath)
        .pipe(Effect.orElseSucceed(() => ""));
      const decoded = decodePackageVersion(installed);
      if (Option.isNone(decoded)) return null;
      const currentVersion = decoded.value.version;
      const latestVersion = yield* resolveLatestNpmVersion(name);
      if (latestVersion === null) return null;
      if (compareSemverVersions(currentVersion, latestVersion) >= 0) return [];
      const notes = yield* lookupChangelogNotes(name, currentVersion, latestVersion);
      return [{ name, currentVersion, latestVersion, notes } satisfies ProviderComponentUpdate];
    }),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((results) => {
      const updates = results.flatMap((result) => result ?? []);
      // An unchecked package must not read as current; one found behind is still worth offering.
      return updates.length === 0 && results.includes(null) ? null : updates;
    }),
  );

/** Pi-Bolt installs through npm as `pi-bolt` and self-updates into `~/.pi-bolt`. */
export function isPiBoltCommandPath(commandPath: string): boolean {
  return /(?:^|[\\/])(?:\.?pi-bolt)(?:[\\/]|\.exe$|$)/i.test(commandPath);
}

/** The installer's layout, `<dir>/pi-bolt-<platform>/pi`, as Pi-Bolt's own install check reads it. */
export function isPiBoltInstallerPath(realCommandPath: string): boolean {
  return (
    /[\\/]pi-bolt-(?:linux|darwin|win32)-[^\\/]+[\\/][^\\/]+$/i.test(realCommandPath) &&
    !/[\\/]npm[\\/]\d+\.\d+\.\d+[\\/]pi-bolt-/i.test(realCommandPath) &&
    !/[\\/](?:Cellar[\\/]pi-bolt|scoop[\\/]apps[\\/]pi-bolt|mise[\\/]installs)[\\/]/i.test(
      realCommandPath,
    )
  );
}

const PI_BOLT_EXTENSIONS_UPDATE_ARGS = ["update", "--extensions"];

const resolvePiBoltUpdate = Effect.fn("PiMaintenance.resolvePiBoltUpdate")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  if (isPiBoltInstallerPath(context.realCommandPath)) {
    // One action brings Pi-Bolt and every package current, in this instance's agent directory.
    return makeProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: PI_BOLT_PACKAGE,
      updateExecutable: context.resolvedCommandPath,
      updateArgs: ["update", "--all"],
      updateLockKey: `pi-bolt:${context.realCommandPath}`,
      env: context.env,
      platform: context.platform,
    });
  }
  const packageManaged = yield* PI_BOLT_PACKAGE_MANAGED.resolve(context);
  const packages = makeProviderMaintenanceCapabilities({
    provider: DRIVER_KIND,
    packageName: PI_BOLT_PACKAGE,
    updateExecutable: context.resolvedCommandPath,
    updateArgs: PI_BOLT_EXTENSIONS_UPDATE_ARGS,
    updateLockKey: `pi-bolt:${context.realCommandPath}`,
    env: context.env,
    platform: context.platform,
  }).update;
  const update = packageManaged.update;
  if (update === null || packages === null) return { ...packageManaged, update: packages };
  return {
    ...packageManaged,
    update: {
      ...update,
      command: `${update.command} && ${packages.command}`,
      // The packages step must reach this instance's agent directory.
      env: context.env,
      followUps: [{ executable: packages.executable, args: packages.args }],
    },
  };
});

const resolvePiBoltMaintenance = Effect.fn("PiMaintenance.resolvePiBolt")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const versionOutput = yield* runProbe(context.resolvedCommandPath, ["--version"], context.env);
  const installedVersion = versionOutput === null ? null : parsePiBoltVersion(versionOutput);
  const agentDir = piAgentDirectory(context.env);
  const packageNames = agentDir === null ? [] : yield* readPiNpmPackageNames(agentDir);
  const capabilities = yield* resolvePiBoltUpdate(context);
  return {
    ...capabilities,
    installedVersion,
    ...(agentDir === null || packageNames.length === 0
      ? {}
      : {
          componentCacheKeys: packageNames,
          lookupComponentUpdates: lookupPiPackageUpdates(agentDir, packageNames).pipe(
            Effect.provideContext(services),
          ),
        }),
  };
});

export const PI_MAINTENANCE: ProviderMaintenanceCapabilitiesResolver = {
  resolve: (context) =>
    context !== null &&
    (isPiBoltCommandPath(context.realCommandPath) || isPiBoltCommandPath(context.binaryPath))
      ? resolvePiBoltMaintenance(context)
      : NODE_PI.resolve(context),
};
