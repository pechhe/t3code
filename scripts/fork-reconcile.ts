#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Repository inspection CLI shared by fork checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { auditLockfile, type LockfileDowngrade } from "./lib/fork-lockfile-audit.ts";
import { globMatcher, REMOVED_PATHS_FILE, removedPathFiles } from "./lib/fork-removed-paths.ts";
import { requireRepositoryNode } from "./fork-upstream-receipt.ts";

export { requireRepositoryNode };
// A non-colocated jj workspace shares its integration checkout's Git object store.
export function gitRepository(repo: string): string {
  if (NodeFS.existsSync(NodePath.join(repo, ".git"))) return repo;
  const pointer = NodePath.join(repo, ".jj", "repo");
  if (!NodeFS.existsSync(pointer)) return repo;
  const store = NodeFS.statSync(pointer).isDirectory()
    ? pointer
    : NodePath.resolve(NodePath.dirname(pointer), NodeFS.readFileSync(pointer, "utf8").trim());
  const backend = NodePath.join(store, "store");
  const target = NodePath.join(backend, "git_target");
  return NodeFS.existsSync(target)
    ? NodePath.resolve(backend, NodeFS.readFileSync(target, "utf8").trim())
    : NodePath.join(backend, "git");
}

function repositoryGit(repo: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync(
    "git",
    ["-c", "core.quotePath=false", "-C", gitRepository(repo), ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

// A SlipJay workspace is a jj workspace without a Git checkout of its own: Git there reads the
// store's HEAD, index and work tree, which belong to the integration checkout, not to this change.
export function sharedStoreWorkspace(repo: string): boolean {
  return (
    !NodeFS.existsSync(NodePath.join(repo, ".git")) && NodeFS.existsSync(NodePath.join(repo, ".jj"))
  );
}

export function workspaceRevision(repo: string): string {
  if (!NodeFS.existsSync(NodePath.join(repo, ".jj")))
    return repositoryGit(repo, ["rev-parse", "HEAD"]);
  return NodeChildProcess.execFileSync("jj", ["log", "-r", "@", "--no-graph", "-T", "commit_id"], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function reconciliationFiles(repo: string, rev = workspaceRevision(repo)) {
  const merge = repositoryGit(repo, ["rev-list", "--first-parent", "--merges", "-n1", rev]);
  if (!merge) throw new Error("No upstream merge on the candidate's first-parent history.");
  // Remerge diff includes every resolution, even one that chose a parent's version.
  const resolutions = repositoryGit(repo, [
    "show",
    "--format=",
    "--diff-merges=remerge",
    "--name-only",
    merge,
  ]);
  const edits = repositoryGit(repo, ["diff", "--name-only", "--no-renames", merge, rev, "--"]);
  return {
    merge,
    rev,
    files: [...new Set(`${resolutions}\n${edits}`.split("\n").filter(Boolean))].sort(),
  };
}

export function conflictFiles(repo: string, fork: string, upstream: string): readonly string[] {
  const result = NodeChildProcess.spawnSync(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "-C",
      gitRepository(repo),
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      fork,
      upstream,
    ],
    { encoding: "utf8" },
  );
  if ((result.status !== 0 && result.status !== 1) || !/^[a-f0-9]{40,64}\0/.test(result.stdout))
    throw result.error ?? new Error(result.stderr || "merge-tree failed");
  return result.stdout.split("\0").slice(1).filter(Boolean);
}

// Deletes the files the fork removed from upstream, which an upstream merge restores. In a Git
// checkout the deletion is staged too, so it settles a modify/delete conflict; a jj workspace
// records the deletion itself.
export function dropUpstreamRemovals(
  repo: string,
  paths?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const files = removedPathFiles(repo, paths);
  const protectedFile = files.find(
    (file) =>
      file === MIGRATION_MANIFEST ||
      file === PEACH_MIGRATIONS ||
      file === MIGRATION_LOCK ||
      file.startsWith(`${MIGRATION_DIR}/`),
  );
  if (protectedFile)
    throw new Error(`Cannot drop a migration during preparation: ${protectedFile}.`);
  if (files.length === 0) return files;
  for (const file of files) NodeFS.rmSync(NodePath.join(repo, file), { force: true });
  if (NodeFS.existsSync(NodePath.join(repo, ".git"))) {
    NodeChildProcess.execFileSync(
      "git",
      ["-C", repo, "rm", "--quiet", "--force", "--cached", "--", ...files],
      {
        stdio: "ignore",
      },
    );
  }
  return files;
}

const UPSTREAM_SIDE_PATHS = [".repos/**/*", "pnpm-lock.yaml", "tests/durations.json"].map(
  globMatcher,
);
const GENERATED_MOBILE = new Set([
  "apps/mobile/generated-uniwind-themes.css",
  "apps/mobile/generated-uniwind-theme-names.json",
  "apps/mobile/generated-uniwind-default-theme-variables.json",
  "apps/mobile/clerk-theme.json",
]);
const MOBILE_SHIMS = [
  "apps/mobile/vite.config.ts",
  "apps/mobile/test/stubs/**/*",
  "apps/mobile/src/features/layout/workspace/workspace-selection-store.test.ts",
  "apps/mobile/src/components/ui/AppSymbol.android.tsx",
  "apps/mobile/uniwind-types.d.ts",
  "apps/mobile/src/state/use-thread-composer-state.ts",
].map(globMatcher);
// `gt generate` writes these catalogs, but their non-English values are translated by hand, so a
// conflicted catalog is merged per key rather than reset: a reset would lose the fork's translations.
const CATALOG_PATHS = ["web", "mobile", "desktop"].map((app) =>
  globMatcher(`apps/${app}/src/i18n/translations/*.json`),
);

type Catalog = Record<string, unknown>;

/**
 * Three-way merge of one translation catalog by key: start from upstream's, keep keys the fork
 * added, and take whichever side changed a key from the base (upstream wins when both did).
 */
function mergeCatalog(base: Catalog, ours: Catalog, theirs: Catalog): Catalog {
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const merged: Catalog = {};
  for (const [key, value] of Object.entries(theirs)) {
    const inBase = Object.hasOwn(base, key);
    if (Object.hasOwn(ours, key))
      merged[key] = inBase && same(value, base[key]) ? ours[key] : value;
    else if (!inBase || !same(value, base[key])) merged[key] = value;
  }
  for (const [key, value] of Object.entries(ours)) {
    if (Object.hasOwn(theirs, key)) continue;
    if (!Object.hasOwn(base, key) || !same(value, base[key])) merged[key] = value;
  }
  return merged;
}

function git(repo: string, args: ReadonlyArray<string>, input?: string) {
  return NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", "-C", repo, ...args], {
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
  });
}

function checkedGit(repo: string, args: ReadonlyArray<string>, input?: string): string {
  const result = git(repo, args, input);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

function readTreeFile(repo: string, ref: string, path: string): string | null {
  const entry = checkedGit(repo, ["--literal-pathspecs", "ls-tree", "-rz", ref, "--", path]);
  if (!entry) return null;
  return checkedGit(repo, ["show", `${ref}:${path}`]);
}

function lineDeltas(repo: string, from: string, to: string) {
  const rows = checkedGit(repo, ["diff", "--numstat", "-z", "--no-renames", from, to, "--"]);
  return new Map(
    rows
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const [, added, deleted, path] = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row)!;
        return [path!, (Number(added) || 0) + (Number(deleted) || 0)] as const;
      }),
  );
}

const TRANSLATIONS = globMatcher("apps/*/src/i18n/translations/**/*");
const SOURCE_OR_TEST =
  /\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|sh|bash|py|rs|go|swift|kt|kts|[mh]|mm|c|cc|cpp|sql|snap)$/i;

export function auditMerge(repo: string, revision = workspaceRevision(repo)) {
  const repository = gitRepository(repo);
  const rev = checkedGit(repository, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${revision}^{commit}`,
  ]).trim();
  const merge = repositoryGit(repo, ["rev-list", "--first-parent", "--merges", "-n1", rev]);
  if (!merge) throw new Error("No upstream merge on the candidate's first-parent history.");
  const [forkBase, upstreamTarget] = repositoryGit(repo, [
    "show",
    "-s",
    "--format=%P",
    merge,
  ]).split(" ");
  if (!forkBase || !upstreamTarget) throw new Error(`Could not identify both parents of ${merge}.`);
  const upstreamBase = repositoryGit(repo, ["merge-base", forkBase, upstreamTarget]);
  const readFile = (ref: string, path: string) => readTreeFile(repository, ref, path);
  const removed = JSON.parse(readFile(rev, REMOVED_PATHS_FILE) ?? '{"paths":[]}') as {
    paths: string[];
  };
  const removedMatchers = removed.paths.map(globMatcher);
  const excluded = (path: string) =>
    TRANSLATIONS(path) ||
    GENERATED_MOBILE.has(path) ||
    UPSTREAM_SIDE_PATHS.some((match) => match(path)) ||
    removedMatchers.some((match) => match(path));
  const upstreamLines = lineDeltas(repository, upstreamBase, upstreamTarget);
  const candidateLines = lineDeltas(repository, forkBase, rev);
  const conflictedFiles = [...new Set(conflictFiles(repo, forkBase, upstreamTarget))]
    .filter((path) => !excluded(path))
    .sort()
    .map((path) => {
      const upstreamDelta = upstreamLines.get(path) ?? 0;
      const candidateDelta = candidateLines.get(path) ?? 0;
      const log = repositoryGit(repo, [
        "--literal-pathspecs",
        "log",
        "--format=%H%x09%s",
        `${upstreamBase}..${upstreamTarget}`,
        "--",
        path,
      ]);
      return {
        path,
        upstreamCommits: log
          ? log.split("\n").map((line) => ({
              commit: line.slice(0, line.indexOf("\t")),
              subject: line.slice(line.indexOf("\t") + 1),
            }))
          : [],
        upstreamDelta,
        candidateDelta,
        droppedUpstreamChange: upstreamDelta > 0 && candidateDelta === 0,
      };
    });
  const priorForkLines = lineDeltas(repository, upstreamBase, forkBase);
  const forkDeltaGrowth = [...lineDeltas(repository, upstreamTarget, rev)]
    .flatMap(([path, after]) => {
      if (excluded(path) || path.startsWith("fork/") || !SOURCE_OR_TEST.test(path)) return [];
      const before = priorForkLines.get(path) ?? 0;
      return after - before > 15 ? [{ path, before, after, growth: after - before }] : [];
    })
    .sort((a, b) => b.growth - a.growth);
  const lockfileDowngrades = auditLockfile(readFile, {
    forkBase,
    candidate: rev,
    upstreamTarget,
    upstreamBase,
  });
  return {
    rev,
    merge,
    forkBase,
    upstreamTarget,
    upstreamBase,
    conflictedFiles,
    forkDeltaGrowth,
    lockfileDowngrades,
  };
}

function readCatalog(repo: string, spec: string): { text: string; catalog: Catalog } | null {
  const shown = git(repo, ["show", spec]);
  if (shown.status !== 0) return null;
  try {
    const catalog: unknown = JSON.parse(shown.stdout);
    if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)) return null;
    return { text: shown.stdout, catalog: catalog as Catalog };
  } catch {
    return null;
  }
}

const MIGRATION_DIR = "apps/server/src/persistence/Migrations";
const MIGRATION_MANIFEST = `${MIGRATION_DIR}.ts`;

// @effect-diagnostics-next-line extendsNativeError:off - The plain Node CLI handles this refusal directly.
class ManualMigrationResolution extends Error {}

function migrationFilename(id: number, name: string) {
  return `${String(id).padStart(3, "0")}_${name}.ts`;
}

function migrationIdentifier(id: number) {
  return `Migration${String(id).padStart(4, "0")}`;
}

const PEACH_MIGRATIONS = "apps/server/src/persistence/PeachMigrations.ts";
const MIGRATION_LOCK = "fork/migrations.lock";
const RUNTIME_REVIEW =
  "Review upstream migration runtime validation and head reporting; registration is prepared, runtime remains unmerged.";

function parseMigrations(text: string, ref: string, peach?: string) {
  const invalid = (detail: string) =>
    new ManualMigrationResolution(`Cannot read migrations at ${ref}: ${detail}.`);
  const imports = /^import (Migration\d+) from "\.\/Migrations\/(\w+\.ts)";\r?\n/gm;
  function readList(source: string, key: string) {
    const pattern = new RegExp(`^const ${key} = \\[\\r?\\n([\\s\\S]*?)^\\] as const;$`, "gm");
    const blocks = [...source.matchAll(pattern)];
    const block = blocks[0];
    if (!block || blocks.length !== 1) throw invalid(`expected a single ${key} block`);
    const lines = [...source.matchAll(imports)];
    const byIdentifier = new Map(lines.map(([, ident, file]) => [ident, file]));
    const last = lines.at(-1);
    const start = lines[0]?.index;
    const importEnd = last ? last.index + last[0].length : 0;
    if (start === undefined || source.slice(start, block.index).replace(imports, "").trim())
      throw invalid(`unexpected source between imports and ${key}`);
    const entries = block[1]!
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trimStart().startsWith("//"))
      .map((line, index) => {
        const tuple = /^  \[(\d+), "(\w+)", (Migration\d+)\],$/.exec(line);
        if (!tuple) throw invalid(`unrecognised entry ${line.trim()}`);
        const [, number, name, ident] = tuple;
        const id = Number(number);
        const file = byIdentifier.get(ident!);
        if (
          (key !== "peachEntries" && id !== index + 1) ||
          ident !== migrationIdentifier(id) ||
          !file
        )
          throw invalid(`expected ordered ID and matching import for ${line.trim()}`);
        return { id, name: name!, file, names: [name!] };
      });
    if (lines.length !== entries.length || byIdentifier.size !== entries.length)
      throw invalid("imports do not match the registered entries");
    const end = block.index + block[0].length;
    return {
      entries,
      start,
      end,
      importEnd,
      entriesEnd: end - "] as const;".length,
      outside: source.slice(0, start) + source.slice(end),
    };
  }
  const list = readList(text, peach === undefined ? "migrationEntries" : "upstreamEntries");
  const entries = [...list.entries];
  if (peach !== undefined) {
    if (!text.includes("const migrationEntries = withPeachMigrations(upstreamEntries);"))
      throw invalid("missing Peach registration");
    let previous = 0;
    for (const entry of readList(peach, "peachEntries").entries) {
      if (entry.id <= previous || entry.id > entries.length + 1)
        throw invalid(`invalid Peach slot ${entry.id}`);
      previous = entry.id;
      entries.splice(entry.id - 1, 0, entry);
    }
    entries.forEach((entry, index) => {
      entry.id = index + 1;
    });
  }

  const aliases = /^const earlierMigrationNames[^\n]* = new Map\(\[\r?\n([\s\S]*?)^\]\);$/m.exec(
    text,
  );
  if (!aliases && /^const earlierMigrationNames\b/m.test(text))
    throw invalid("unrecognised earlierMigrationNames block");
  for (const line of aliases?.[1]?.split(/\r?\n/) ?? []) {
    if (line.trim() === "" || line.trimStart().startsWith("//")) continue;
    const match = /^\s*\[(\d+), \[("\w+"(?:, "\w+")*)\]\],\s*$/.exec(line);
    const entry = match && entries[Number(match[1]) - 1];
    if (!entry || !match) throw invalid(`unrecognised alias ${line.trim()}`);
    for (const [, alias] of match[2]!.matchAll(/"(\w+)"/g)) entry.names.push(alias!);
  }
  const byName = new Map<string, (typeof entries)[number]>();
  for (const entry of entries) {
    if (!entry.names.some((name) => entry.file === migrationFilename(entry.id, name)))
      throw invalid(`import ${entry.file} does not match migration ${entry.id} (${entry.name})`);
    for (const name of entry.names) {
      if (byName.has(name)) throw invalid(`ambiguous name or alias ${name}`);
      byName.set(name, entry);
    }
  }

  return { ...list, upstream: list.entries, entries, byName };
}

function migrationBlobs(repo: string, ref: string) {
  const blobs = new Map<string, string>();
  for (const line of checkedGit(repo, ["ls-tree", "-rz", ref, "--", MIGRATION_DIR]).split("\0")) {
    const match = /^100644 blob (\w+)\t(.+)$/.exec(line);
    if (match) blobs.set(match[2]!, match[1]!);
  }
  return blobs;
}

function indexStage(repo: string, stage: number) {
  return git(repo, ["show", `:${stage}:${MIGRATION_MANIFEST}`]).stdout;
}

function migrationAt(repo: string, ref: string, path: string): string | null {
  const entry = checkedGit(repo, ["ls-tree", ref, "--", path]);
  if (!entry) return null;
  if (!entry.startsWith("100644 blob "))
    throw new ManualMigrationResolution(`Expected a regular migration file at ${ref}:${path}.`);
  return checkedGit(repo, ["show", `${ref}:${path}`]);
}

function mergeBase(repo: string, upstream: string): string | null {
  const result = git(repo, ["merge-base", "--all", "HEAD", upstream]);
  if (result.error) throw result.error;
  const base = result.stdout.trim();
  if (result.status === 1 && !base) return null;
  if (result.status !== 0 || base.includes("\n"))
    throw new ManualMigrationResolution("Could not identify a single migration merge base.");
  return base;
}

interface RenumberedMigration {
  readonly name: string;
  readonly upstreamId: number;
  readonly forkId: number;
  readonly cutoffRewrites: ReadonlyArray<{ readonly from: number; readonly to: number }>;
}

/** Append upstream migrations without changing anything already registered by the fork. */
export function renumberMigrations(
  repo: string,
  upstreamRef: string,
): ReadonlyArray<RenumberedMigration> {
  if (sharedStoreWorkspace(repo))
    throw new ManualMigrationResolution(
      "Renumber migrations in a Git checkout, not a shared-store workspace.",
    );
  const upstream = checkedGit(repo, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${upstreamRef}^{commit}`,
  ]).trim();
  const baseRef = mergeBase(repo, upstream);
  const forkText = migrationAt(repo, "HEAD", MIGRATION_MANIFEST);
  const upstreamText = migrationAt(repo, upstream, MIGRATION_MANIFEST);
  if (forkText === null || upstreamText === null)
    throw new ManualMigrationResolution(`${MIGRATION_MANIFEST} is missing on one side.`);
  const peach = migrationAt(repo, "HEAD", PEACH_MIGRATIONS);
  const lock = migrationAt(repo, "HEAD", MIGRATION_LOCK);
  const baseText = baseRef && migrationAt(repo, baseRef, MIGRATION_MANIFEST);
  if (!baseRef || !baseText || !peach || !lock)
    throw new ManualMigrationResolution(
      "Missing migration base, Peach registrations or history lock.",
    );
  const fork = parseMigrations(forkText, "HEAD", peach);
  const theirs = parseMigrations(upstreamText, upstream);
  const base = parseMigrations(baseText, baseRef);
  const reviewRuntime = theirs.outside !== base.outside;
  if (theirs.entries.some((entry) => entry.names.length !== 1))
    throw new ManualMigrationResolution("Upstream migration aliases require manual review.");
  const forkBlobs = migrationBlobs(repo, "HEAD");
  const original = migrationBlobs(repo, baseRef);
  const incoming = migrationBlobs(repo, upstream);
  const history = lock.trimEnd().split("\n");
  for (const entry of fork.entries) {
    const blob = forkBlobs.get(`${MIGRATION_DIR}/${entry.file}`);
    if (!blob || history[entry.id - 1] !== [blob, entry.file, ...entry.names].join(" "))
      throw new ManualMigrationResolution(
        `Changed or missing Peach migration ${entry.file}; verify against ${MIGRATION_LOCK}.`,
      );
  }
  if (history.length !== fork.entries.length || fork.upstream.length < base.entries.length)
    throw new ManualMigrationResolution(
      "Missing or unexpected historical migration registration in HEAD.",
    );
  for (const entry of base.entries) {
    const path = `${MIGRATION_DIR}/${entry.file}`;
    const next = theirs.entries[entry.id - 1];
    if (
      next?.name !== entry.name ||
      next.file !== entry.file ||
      !fork.upstream[entry.id - 1]?.names.includes(entry.name)
    )
      throw new ManualMigrationResolution(
        `Upstream removed or renamed existing migration ${entry.name} or changed its order.`,
      );
    if (!original.has(path) || original.get(path) !== incoming.get(path))
      throw new ManualMigrationResolution(
        `Changed or missing historical upstream migration ${path}; compare with ${baseRef}.`,
      );
  }
  // Compare staged and unstaged bodies with Peach HEAD, not upstream's differently numbered files.
  const paths = [PEACH_MIGRATIONS, ...fork.entries.map(({ file }) => `${MIGRATION_DIR}/${file}`)];
  for (const args of [["--cached", "HEAD"], []]) {
    const dirty = checkedGit(repo, ["diff", ...args, "--name-only", "--", ...paths]).trim();
    if (dirty)
      throw new ManualMigrationResolution(
        `Local or merged changes to historical migrations: ${dirty}.`,
      );
  }
  // Standalone preparation can be committed without a merge parent. Recognise
  // that replay only when the whole additional suffix matches, including blobs.
  if (fork.upstream.length > base.entries.length) {
    if (
      fork.upstream.length !== theirs.entries.length ||
      reviewRuntime ||
      theirs.entries.slice(base.entries.length).some((entry) => {
        const existing = fork.upstream[entry.id - 1]!;
        return (
          existing.name !== entry.name ||
          forkBlobs.get(`${MIGRATION_DIR}/${existing.file}`) !==
            incoming.get(`${MIGRATION_DIR}/${entry.file}`)
        );
      })
    )
      throw new ManualMigrationResolution(
        "Unexpected migration registrations beyond the merge base.",
      );
    return [];
  }
  const additions: RenumberedMigration[] = [];
  const writes = new Map<string, string>();
  const oldPaths = new Map<string, string>();
  let newImports = "";
  let newEntries = "";
  let newLock = lock;
  const newline = forkText.includes("\r\n") ? "\r\n" : "\n";
  for (const migration of theirs.entries.slice(base.entries.length)) {
    if (migration.names.some((name) => fork.byName.has(name)))
      throw new ManualMigrationResolution(
        `Both sides added migration ${migration.name}; verify the collision manually.`,
      );
    const oldPath = `${MIGRATION_DIR}/${migration.file}`;
    const contents = migrationAt(repo, upstream, oldPath);
    if (
      !contents ||
      original.has(oldPath) ||
      forkBlobs.has(oldPath) ||
      checkedGit(repo, ["hash-object", "--stdin"], contents).trim() !== incoming.get(oldPath)
    )
      throw new ManualMigrationResolution(
        `Upstream migration file is missing or not new: ${oldPath}.`,
      );
    const forkId = fork.entries.length + additions.length + 1;
    const upstreamId = migration.id;
    const cutoffRewrites: Array<{ from: number; to: number }> = [];
    const newFile = migrationFilename(forkId, migration.name);
    const newPath = `${MIGRATION_DIR}/${newFile}`;
    newLock += `${incoming.get(oldPath)} ${newFile} ${migration.name}\n`;
    writes.set(newPath, contents);
    oldPaths.set(oldPath, contents);
    const oldTestPath = oldPath.replace(/\.ts$/, ".test.ts");
    const test = migrationAt(repo, upstream, oldTestPath);
    if (test !== null) {
      if (
        original.has(oldTestPath) ||
        forkBlobs.has(oldTestPath) ||
        test.includes("/" + migration.file.slice(0, -3)) ||
        checkedGit(repo, ["hash-object", "--stdin"], test).trim() !== incoming.get(oldTestPath)
      )
        throw new ManualMigrationResolution(
          `Review conflicting or path-dependent test: ${oldTestPath}.`,
        );
      oldPaths.set(oldTestPath, test);
      const rewritten = test.replace(
        /\btoMigrationInclusive\b(?:([ \t]*:\s*)(0|[1-9]\d*)(?=\s*[,}]))?/g,
        (key, prefix: string | undefined, number: string | undefined) => {
          const from = Number(number);
          if (!prefix || (from !== upstreamId && from !== upstreamId - 1))
            throw new ManualMigrationResolution(
              `Unsafe toMigrationInclusive cutoff in ${oldTestPath}; expected ${upstreamId - 1} or ${upstreamId} as a decimal literal.`,
            );
          const to = from + forkId - upstreamId;
          if (from === to) return key;
          cutoffRewrites.push({ from, to });
          return `toMigrationInclusive${prefix}${to}`;
        },
      );
      writes.set(newPath.replace(/\.ts$/, ".test.ts"), rewritten);
    }
    const ident = migrationIdentifier(upstreamId);
    newImports += `import ${ident} from "./Migrations/${newFile}";${newline}`;
    newEntries += `  [${upstreamId}, "${migration.name}", ${ident}],${newline}`;
    additions.push({
      name: migration.name,
      upstreamId,
      forkId,
      cutoffRewrites,
    });
  }
  const delta = checkedGit(repo, [
    "diff",
    "--no-renames",
    "--name-only",
    baseRef,
    upstream,
    "--",
    MIGRATION_DIR,
    PEACH_MIGRATIONS,
    MIGRATION_LOCK,
  ]).trim();
  for (const path of delta.split("\n").filter(Boolean)) {
    if (!oldPaths.has(path))
      throw new ManualMigrationResolution(`Unexpected migration change: ${path}.`);
  }
  if (!additions.length) {
    if (reviewRuntime)
      throw new ManualMigrationResolution(
        "Review upstream runtime changes outside migration imports and entries.",
      );
    return [];
  }
  const registration =
    forkText.slice(fork.start, fork.importEnd) +
    newImports +
    forkText.slice(fork.importEnd, fork.entriesEnd) +
    newEntries +
    forkText.slice(fork.entriesEnd, fork.end);
  let manifest = forkText.slice(0, fork.start) + registration + forkText.slice(fork.end);
  const workingFile = (path: string) => {
    const absolute = NodePath.join(repo, path);
    const stat = NodeFS.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || (stat.mode & 0o111) !== 0)
      throw new ManualMigrationResolution(`Expected a regular, non-executable file: ${path}.`);
    return NodeFS.readFileSync(absolute, "utf8");
  };
  const indexFile = (path: string) => {
    const entries = checkedGit(repo, ["ls-files", "--stage", "--", path]);
    const blob = /^100644 ([a-f0-9]+) 0\t/.exec(entries)?.[1];
    if (blob) return { contents: checkedGit(repo, ["cat-file", "blob", blob]), unmerged: false };
    if (/^\d+ [a-f0-9]+ [123]\t/.test(entries)) return { contents: null, unmerged: true };
    if (entries) throw new ManualMigrationResolution(`Unexpected index entry for ${path}.`);
    return { contents: null, unmerged: false };
  };
  const stagedManifest = indexFile(MIGRATION_MANIFEST);
  const workingManifest = workingFile(MIGRATION_MANIFEST);
  const stagedLock = indexFile(MIGRATION_LOCK);
  const workingLock = workingFile(MIGRATION_LOCK);
  if (stagedLock.contents === newLock && workingLock === newLock) {
    // A prior preparation may still be waiting for runtime review. Never replace
    // the operator's resolution, and verify the entire prepared batch on replay.
    if (
      !workingManifest?.includes(registration) ||
      (!stagedManifest.unmerged && stagedManifest.contents !== workingManifest)
    )
      throw new ManualMigrationResolution("Prepared migration registration has local edits.");
    for (const path of new Set([...writes.keys(), ...oldPaths.keys()])) {
      const staged = indexFile(path);
      const expected = writes.get(path) ?? null;
      if (staged.unmerged || staged.contents !== expected || workingFile(path) !== expected)
        throw new ManualMigrationResolution(`Prepared migration has local edits: ${path}.`);
    }
    return [];
  }
  if (stagedLock.contents !== lock || workingLock !== lock)
    throw new ManualMigrationResolution(`${MIGRATION_LOCK} contains local edits.`);
  if (stagedManifest.unmerged) {
    if (
      !workingManifest ||
      workingManifest !== migrationAt(repo, "AUTO_MERGE", MIGRATION_MANIFEST) ||
      indexStage(repo, 2) !== forkText ||
      indexStage(repo, 3) !== upstreamText
    )
      throw new ManualMigrationResolution(
        `${MIGRATION_MANIFEST} contains local or conflicting edits.`,
      );
  } else if (
    workingManifest !== stagedManifest.contents ||
    (workingManifest !== forkText && workingManifest !== manifest)
  )
    throw new ManualMigrationResolution(
      `${MIGRATION_MANIFEST} contains local or unexpected merged edits.`,
    );
  if (reviewRuntime) {
    // Resolve registration only. Keep all three index stages even when Git
    // combined the runtime cleanly; those hunks still require explicit review.
    const loader = (source: string) =>
      /export const migrationManifest = [\s\S]*?const FIRST_V2_MIGRATION_ID = \d+;/.exec(
        source,
      )?.[0];
    const start = workingManifest?.indexOf("import Migration0001 ") ?? -1;
    const end = workingManifest?.indexOf("] as const;", start) ?? -1;
    const suffix = workingManifest?.slice(end + "] as const;".length);
    if (
      !stagedManifest.unmerged ||
      !workingManifest ||
      start < 0 ||
      end < start ||
      !loader(baseText) ||
      loader(baseText) !== loader(upstreamText) ||
      upstreamText.includes("earlierMigrationNames") ||
      !suffix?.includes("const migrationEntries = withPeachMigrations(upstreamEntries);") ||
      !workingManifest.slice(start, end).includes("const upstreamEntries = [")
    )
      throw new ManualMigrationResolution(
        `${MIGRATION_MANIFEST} has upstream changes outside migration imports and entries; review runtime before proceeding.`,
      );
    manifest = workingManifest.slice(0, start) + registration + suffix;
  }

  const directory = NodePath.join(repo, MIGRATION_DIR);
  if (
    !NodeFS.existsSync(directory) ||
    NodeFS.realpathSync(directory) !== NodePath.join(NodeFS.realpathSync(repo), MIGRATION_DIR)
  )
    throw new ManualMigrationResolution(
      `Migration directory is missing or redirected: ${MIGRATION_DIR}.`,
    );
  const removals: string[] = [];
  // Validate every path before making any writes; only remove pristine incoming files.
  for (const path of new Set([...writes.keys(), ...oldPaths.keys()])) {
    if (migrationAt(repo, "HEAD", path) !== null) {
      if (writes.has(path))
        throw new ManualMigrationResolution(
          `Migration destination already exists in fork HEAD: ${path}.`,
        );
      continue;
    }
    const staged = indexFile(path);
    const incoming = oldPaths.get(path);
    if (
      staged.unmerged ||
      workingFile(path) !== staged.contents ||
      (staged.contents !== null && staged.contents !== incoming)
    )
      throw new ManualMigrationResolution(
        `Migration path contains local or conflicting changes: ${path}.`,
      );
    if (!writes.has(path) && staged.contents !== null) removals.push(path);
  }

  for (const [path, contents] of writes) NodeFS.writeFileSync(NodePath.join(repo, path), contents);
  NodeFS.writeFileSync(NodePath.join(repo, MIGRATION_MANIFEST), manifest);
  NodeFS.writeFileSync(NodePath.join(repo, MIGRATION_LOCK), newLock);
  if (removals.length > 0) checkedGit(repo, ["rm", "--quiet", "--force", "--", ...removals]);
  checkedGit(repo, [
    "add",
    "--",
    MIGRATION_LOCK,
    ...(reviewRuntime ? [] : [MIGRATION_MANIFEST]),
    ...writes.keys(),
  ]);
  return additions;
}

export interface PreparedMerge {
  readonly dropped: ReadonlyArray<string>;
  /** Null outside a merge state, where only the removed upstream paths are dropped. */
  readonly upstream: string | null;
  readonly upstreamSide: ReadonlyArray<string>;
  readonly generatedMobile: ReadonlyArray<string>;
  readonly unmergedShims: ReadonlyArray<string>;
  readonly renumberedMigrations: ReadonlyArray<RenumberedMigration>;
  readonly migrationWarning: string | null;
  readonly mergedCatalogs: ReadonlyArray<string>;
  /** Catalogs left conflicted because a side was missing or unparseable. */
  readonly unmergedCatalogs: ReadonlyArray<string>;
  readonly lockfileDowngrades: ReadonlyArray<LockfileDowngrade>;
}

/** Settle mechanical conflicts without resetting paths that Git already merged cleanly. */
export function prepareMerge(repo: string, upstreamRef?: string): PreparedMerge {
  const dropped = dropUpstreamRemovals(repo);
  const inMerge =
    NodeFS.existsSync(NodePath.join(repo, ".git")) &&
    git(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status === 0;
  if (!inMerge)
    return {
      dropped,
      upstream: null,
      upstreamSide: [],
      generatedMobile: [],
      unmergedShims: [],
      renumberedMigrations: [],
      migrationWarning: null,
      mergedCatalogs: [],
      unmergedCatalogs: [],
      lockfileDowngrades: [],
    };
  const upstream = checkedGit(repo, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${upstreamRef ?? "MERGE_HEAD"}^{commit}`,
  ]).trim();
  const unmerged = checkedGit(repo, ["diff", "--name-only", "--diff-filter=U", "-z"])
    .split("\0")
    .filter(Boolean);

  const catalogFiles: string[] = [];
  const generatedMobile: string[] = [];
  const unmergedShims: string[] = [];
  const upstreamSide: string[] = [];
  for (const file of unmerged) {
    if (CATALOG_PATHS.some((match) => match(file))) catalogFiles.push(file);
    else if (GENERATED_MOBILE.has(file)) generatedMobile.push(file);
    else if (MOBILE_SHIMS.some((match) => match(file))) unmergedShims.push(file);
    else if (file.startsWith("apps/mobile/") || UPSTREAM_SIDE_PATHS.some((match) => match(file)))
      upstreamSide.push(file);
  }
  const takeUpstream = [...upstreamSide, ...generatedMobile];
  if (takeUpstream.length > 0) {
    const nul = (files: ReadonlyArray<string>) => files.map((file) => `${file}\0`).join("");
    const upstreamFiles = new Set(
      checkedGit(repo, [
        "--literal-pathspecs",
        "ls-tree",
        "-rz",
        "--full-tree",
        "--name-only",
        upstream,
        "--",
        ...takeUpstream,
      ]).split("\0"),
    );
    const present = takeUpstream.filter((file) => upstreamFiles.has(file));
    const absent = takeUpstream.filter((file) => !upstreamFiles.has(file));
    if (present.length > 0)
      checkedGit(
        repo,
        [
          "--literal-pathspecs",
          "checkout",
          upstream,
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        nul(present),
      );
    if (absent.length > 0) {
      for (const file of absent) NodeFS.rmSync(NodePath.join(repo, file), { force: true });
      checkedGit(
        repo,
        [
          "--literal-pathspecs",
          "rm",
          "--quiet",
          "--force",
          "--cached",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        nul(absent),
      );
    }
  }

  const lockfileDowngrades = takeUpstream.includes("pnpm-lock.yaml")
    ? auditLockfile((ref, path) => readTreeFile(repo, ref, path), {
        forkBase: "HEAD",
        candidate: upstream,
        upstreamTarget: upstream,
        upstreamBase: mergeBase(repo, upstream),
      })
    : [];

  const mergedCatalogs: Array<string> = [];
  const unmergedCatalogs: Array<string> = [];
  for (const file of catalogFiles) {
    const theirs = readCatalog(repo, `${upstream}:${file}`);
    const ours = readCatalog(repo, `:2:${file}`);
    if (theirs === null || ours === null) {
      unmergedCatalogs.push(file);
      continue;
    }
    const base = readCatalog(repo, `:1:${file}`)?.catalog ?? {};
    const indent = /^\{\r?\n([ \t]+)"/.exec(theirs.text)?.[1] ?? "  ";
    const text = JSON.stringify(mergeCatalog(base, ours.catalog, theirs.catalog), null, indent);
    NodeFS.writeFileSync(
      NodePath.join(repo, file),
      theirs.text.endsWith("\n") ? `${text}\n` : text,
    );
    checkedGit(repo, ["--literal-pathspecs", "add", "--", file]);
    mergedCatalogs.push(file);
  }

  let renumberedMigrations: ReadonlyArray<RenumberedMigration> = [];
  let migrationWarning: string | null = null;
  if (
    checkedGit(repo, [
      "ls-tree",
      "HEAD",
      "--",
      MIGRATION_MANIFEST,
      PEACH_MIGRATIONS,
      MIGRATION_LOCK,
    ]) ||
    checkedGit(repo, ["ls-tree", upstream, "--", MIGRATION_MANIFEST]) ||
    unmerged.includes(MIGRATION_MANIFEST)
  ) {
    try {
      renumberedMigrations = renumberMigrations(repo, upstream);
      if (git(repo, ["ls-files", "-u", "--", MIGRATION_MANIFEST]).stdout)
        migrationWarning = RUNTIME_REVIEW;
    } catch (error) {
      if (!(error instanceof ManualMigrationResolution)) throw error;
      migrationWarning = error.message;
    }
  }
  return {
    dropped,
    upstream,
    upstreamSide,
    generatedMobile,
    unmergedShims,
    renumberedMigrations,
    migrationWarning,
    mergedCatalogs,
    unmergedCatalogs,
    lockfileDowngrades,
  };
}

function printMigrations(migrations: ReadonlyArray<RenumberedMigration>) {
  for (const { name, upstreamId, forkId, cutoffRewrites } of migrations) {
    const cutoffs = cutoffRewrites.map(({ from, to }) => `${from} → ${to}`).join(", ");
    process.stdout.write(
      `migration ${name}: upstream ${upstreamId} → fork ${forkId}${cutoffs ? ` (test cutoffs: ${cutoffs})` : ""}\n`,
    );
  }
}

function formatDowngrade({ path, name, ours, candidate, theirs, base }: LockfileDowngrade) {
  return `  ${path}: ${name} ${ours} → ${candidate} (upstream ${theirs ?? "absent"}, base ${base ?? "absent"})\n`;
}

function printAudit(audit: ReturnType<typeof auditMerge>) {
  process.stdout.write(`Merge ${audit.merge} (candidate ${audit.rev})\n`);
  process.stdout.write(
    `\nConflicted files & upstream commit checklist (${audit.conflictedFiles.length})\n`,
  );
  for (const file of audit.conflictedFiles) {
    process.stdout.write(
      `  ${file.path}: upstream ${file.upstreamDelta}, candidate ${file.candidateDelta} changed lines${file.droppedUpstreamChange ? " — WARNING: potentially dropped upstream change" : ""}\n`,
    );
    for (const commit of file.upstreamCommits)
      process.stdout.write(`    [ ] ${commit.commit.slice(0, 12)} ${commit.subject}\n`);
  }
  process.stdout.write(`\nUnexpected fork-delta growth (${audit.forkDeltaGrowth.length})\n`);
  for (const file of audit.forkDeltaGrowth)
    process.stdout.write(
      `  ${file.path}: ${file.before} → ${file.after} changed lines (+${file.growth})\n`,
    );
  process.stdout.write(`\nLockfile downgrades (${audit.lockfileDowngrades.length})\n`);
  for (const downgrade of audit.lockfileDowngrades)
    process.stdout.write(formatDowngrade(downgrade));
}

function printPreparedMerge(prepared: PreparedMerge) {
  if (prepared.lockfileDowngrades.length > 0) {
    process.stderr.write(
      "WARNING: Taking upstream's pnpm-lock.yaml downgraded dependencies. Preserve the newer-side versions (Decision #6796) before marking the lockfile resolved.\n",
    );
    for (const downgrade of prepared.lockfileDowngrades)
      process.stderr.write(formatDowngrade(downgrade));
  }
  const lines = [
    ...prepared.dropped.map((file) => `dropped ${file}`),
    ...prepared.upstreamSide.map((file) => `upstream ${file}`),
    ...prepared.generatedMobile.map((file) => `generated mobile (upstream) ${file}`),
    ...prepared.mergedCatalogs.map((file) => `catalog ${file}`),
  ];
  for (const line of lines) process.stdout.write(`${line}\n`);
  if (prepared.generatedMobile.length > 0)
    process.stdout.write(
      "Regenerate mobile themes after reconciliation: vp run --filter @t3tools/mobile generate\n",
    );
  printMigrations(prepared.renumberedMigrations);
  for (const file of prepared.unmergedShims)
    process.stderr.write(`Fork mobile shim left conflicted: ${file}\n`);
  if (prepared.migrationWarning) {
    process.stderr.write(`Migration review required: ${prepared.migrationWarning}\n`);
    if (prepared.migrationWarning !== RUNTIME_REVIEW) process.exitCode = 1;
  }
  if (prepared.upstream === null)
    process.stderr.write(
      "No Git merge in progress: dropped removed upstream paths only; nothing was reset.\n",
    );
  for (const file of prepared.unmergedCatalogs)
    process.stderr.write(`Catalog left conflicted (a side is missing or not JSON): ${file}\n`);
}

const USAGE =
  "usage: fork-reconcile.ts <fork commit> <upstream commit> [repository] | drop [repository] | (prepare-merge | renumber-migrations) [repository] [--upstream <ref>] | audit [repository] [--rev <rev>] [--json] [--strict]";

if (import.meta.main) {
  try {
    const [first, second] = process.argv.slice(2);
    if (first === "drop") {
      const repo = second ?? process.cwd();
      requireRepositoryNode(repo, true);
      for (const file of dropUpstreamRemovals(repo)) process.stdout.write(`${file}\n`);
    } else if (first === "audit") {
      const { values, positionals } = NodeUtil.parseArgs({
        args: process.argv.slice(3),
        allowPositionals: true,
        options: {
          rev: { type: "string" },
          json: { type: "boolean" },
          strict: { type: "boolean" },
        },
      });
      if (positionals.length > 1) throw new Error(USAGE);
      const repo = positionals[0] ?? process.cwd();
      requireRepositoryNode(repo, true);
      const audit = auditMerge(repo, values.rev);
      if (values.json) process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
      else printAudit(audit);
      if (
        audit.lockfileDowngrades.length ||
        (values.strict &&
          (audit.forkDeltaGrowth.length ||
            audit.conflictedFiles.some((file) => file.droppedUpstreamChange)))
      )
        process.exitCode = 1;
    } else if (first === "prepare-merge" || first === "renumber-migrations") {
      const rest = process.argv.slice(3);
      const flag = rest.indexOf("--upstream");
      const upstream = flag === -1 ? undefined : rest[flag + 1];
      if (flag !== -1 && !upstream) throw new Error(USAGE);
      const positional = rest.filter(
        (_, index) => flag === -1 || (index !== flag && index !== flag + 1),
      );
      if (positional.length > 1) throw new Error(USAGE);
      const repo = positional[0] ?? process.cwd();
      requireRepositoryNode(repo, true);
      if (first === "renumber-migrations") {
        printMigrations(renumberMigrations(repo, upstream ?? "MERGE_HEAD"));
        if (checkedGit(repo, ["ls-files", "-u", "--", MIGRATION_MANIFEST]))
          process.stderr.write(`${RUNTIME_REVIEW}\n`);
      } else printPreparedMerge(prepareMerge(repo, upstream));
    } else {
      const [fork, upstream, repo = process.cwd()] = process.argv.slice(2);
      requireRepositoryNode(repo, true);
      if (!fork || !upstream) throw new Error(USAGE);
      for (const file of conflictFiles(repo, fork, upstream)) process.stdout.write(`${file}\n`);
    }
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
