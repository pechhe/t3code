#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Repository inspection CLI shared by fork checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { globMatcher, removedPathFiles } from "./lib/fork-removed-paths.ts";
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
      fork,
      upstream,
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if ((result.status !== 0 && result.status !== 1) || !/^[a-f0-9]{40,64}\n?/.test(result.stdout))
    throw new Error(result.stderr || "merge-tree failed");
  return result.stdout.trim().split("\n").slice(1).filter(Boolean);
}

// Deletes the files the fork removed from upstream, which an upstream merge restores. In a Git
// checkout the deletion is staged too, so it settles a modify/delete conflict; a jj workspace
// records the deletion itself.
export function dropUpstreamRemovals(
  repo: string,
  paths?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const files = removedPathFiles(repo, paths);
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

// Vendored references and the lockfile are regenerated (`vpr sync:repos`, `vp i`) after a merge,
// so a conflict in them takes upstream's side.
const UPSTREAM_SIDE_PATHS = [".repos/**/*", "pnpm-lock.yaml"].map(globMatcher);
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

export interface PreparedMerge {
  readonly dropped: ReadonlyArray<string>;
  /** Null outside a merge state, where only the removed upstream paths are dropped. */
  readonly upstream: string | null;
  readonly upstreamSide: ReadonlyArray<string>;
  readonly mergedCatalogs: ReadonlyArray<string>;
  /** Catalogs left conflicted because a side was missing or unparseable. */
  readonly unmergedCatalogs: ReadonlyArray<string>;
}

/**
 * Settles the conflicts no one should resolve by hand, in a Git checkout mid-merge: drops the
 * removed upstream paths, takes upstream's side of conflicted vendored references and the
 * lockfile, and merges conflicted translation catalogs per key, staging each. Only unmerged paths
 * are touched, so the fork's cleanly merged vendored and catalog changes survive.
 */
export function prepareMerge(repo: string, upstreamRef?: string): PreparedMerge {
  const dropped = dropUpstreamRemovals(repo);
  const inMerge =
    NodeFS.existsSync(NodePath.join(repo, ".git")) &&
    git(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status === 0;
  if (!inMerge)
    return { dropped, upstream: null, upstreamSide: [], mergedCatalogs: [], unmergedCatalogs: [] };
  const upstream = checkedGit(repo, [
    "rev-parse",
    "--verify",
    `${upstreamRef ?? "MERGE_HEAD"}^{commit}`,
  ]).trim();
  const unmerged = checkedGit(repo, ["diff", "--name-only", "--diff-filter=U", "-z"])
    .split("\0")
    .filter(Boolean);

  const upstreamSide = unmerged.filter((file) => UPSTREAM_SIDE_PATHS.some((match) => match(file)));
  if (upstreamSide.length > 0) {
    const presence = checkedGit(
      repo,
      ["cat-file", "--batch-check=%(objectname)"],
      upstreamSide.map((file) => `${upstream}:${file}\n`).join(""),
    )
      .trimEnd()
      .split("\n");
    const present = upstreamSide.filter((_, index) => !presence[index]?.endsWith(" missing"));
    const absent = upstreamSide.filter((_, index) => presence[index]?.endsWith(" missing"));
    const nul = (files: ReadonlyArray<string>) => files.map((file) => `${file}\0`).join("");
    if (present.length > 0)
      checkedGit(
        repo,
        ["checkout", upstream, "--pathspec-from-file=-", "--pathspec-file-nul"],
        nul(present),
      );
    if (absent.length > 0) {
      for (const file of absent) NodeFS.rmSync(NodePath.join(repo, file), { force: true });
      checkedGit(
        repo,
        ["rm", "--quiet", "--force", "--cached", "--pathspec-from-file=-", "--pathspec-file-nul"],
        nul(absent),
      );
    }
  }

  const mergedCatalogs: Array<string> = [];
  const unmergedCatalogs: Array<string> = [];
  for (const file of unmerged.filter((path) => CATALOG_PATHS.some((match) => match(path)))) {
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
    checkedGit(repo, ["add", "--", file]);
    mergedCatalogs.push(file);
  }
  return { dropped, upstream, upstreamSide, mergedCatalogs, unmergedCatalogs };
}

const USAGE =
  "usage: fork-reconcile.ts <fork commit> <upstream commit> [repository] | drop [repository] | prepare-merge [repository] [--upstream <ref>]";

if (import.meta.main) {
  try {
    const [first, second] = process.argv.slice(2);
    if (first === "drop") {
      const repo = second ?? process.cwd();
      requireRepositoryNode(repo, true);
      for (const file of dropUpstreamRemovals(repo)) process.stdout.write(`${file}\n`);
    } else if (first === "prepare-merge") {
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
      const prepared = prepareMerge(repo, upstream);
      const lines = [
        ...prepared.dropped.map((file) => `dropped ${file}`),
        ...prepared.upstreamSide.map((file) => `upstream ${file}`),
        ...prepared.mergedCatalogs.map((file) => `catalog ${file}`),
      ];
      for (const line of lines) process.stdout.write(`${line}\n`);
      if (prepared.upstream === null)
        process.stderr.write(
          "No Git merge in progress: dropped removed upstream paths only; nothing was reset.\n",
        );
      for (const file of prepared.unmergedCatalogs)
        process.stderr.write(`Catalog left conflicted (a side is missing or not JSON): ${file}\n`);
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
