#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Plain-Node fork tooling the landing gate's ratchet test imports.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { gitRepository } from "./fork-reconcile.ts";

const SOURCE_MANIFEST = "fork/upstream-touchpoints.json";
const TEST_BASELINE = "fork/upstream-test-touchpoints.json";
const RECEIPT = "fork/upstream-receipt.json";

export interface SourceTouchpoint {
  readonly path: string;
  readonly maxChangedLines: number;
  readonly reason: string;
}

export interface SourceManifest {
  readonly description: string;
  readonly sourceRatchetSlack: number;
  readonly files: ReadonlyArray<SourceTouchpoint>;
}

export interface TestBaseline {
  readonly description: string;
  /** Upstream test file to its ceiling of changed lines (added + deleted) vs the receipt target. */
  readonly files: Readonly<Record<string, number>>;
}

const readJson = <T>(root: string, file: string): T =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8")) as T;

export const readSourceManifest = (root: string) => readJson<SourceManifest>(root, SOURCE_MANIFEST);
export const readTestBaseline = (root: string) => readJson<TestBaseline>(root, TEST_BASELINE);
export const upstreamTarget = (root: string) =>
  readJson<{ readonly upstream: { readonly target: { readonly sha: string } } }>(root, RECEIPT)
    .upstream.target.sha;

/** An upstream test file the ratchet guards: fork-owned `*.fork.test.*` siblings are exempt. */
export function isUpstreamTestFile(file: string): boolean {
  return (
    /\.test\.tsx?$/.test(file) &&
    !/\.fork\.test\.tsx?$/.test(file) &&
    !file.startsWith(".repos/") &&
    !file.startsWith("apps/mobile/")
  );
}

const TEST_PATHSPECS = [
  ":(glob)**/*.test.ts",
  ":(glob)**/*.test.tsx",
  ":(exclude,glob)**/*.fork.test.*",
  ":(exclude).repos",
  ":(exclude)apps/mobile",
];

function git(args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

/**
 * Changed lines (added + deleted) of every upstream file the working tree modifies, among the
 * listed source files and all upstream test files, in one `git diff`. Returns null when the
 * upstream commit is not in a shallow clone's store, so the ratchet cannot be measured there.
 */
export function measureTouchpoints(
  root: string,
  upstreamSha: string,
  sourcePaths: ReadonlyArray<string>,
): Map<string, number> | null {
  const args = [
    "diff",
    "--numstat",
    "--diff-filter=M",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    upstreamSha,
    "--",
    ...TEST_PATHSPECS.slice(0, 2),
    ...sourcePaths.map((path) => `:(literal)${path}`),
    ...TEST_PATHSPECS.slice(2),
  ];
  const checkout = git(["-C", root, "rev-parse", "--show-toplevel"]);
  const ownCheckout =
    checkout.status === 0 &&
    NodeFS.realpathSync(checkout.stdout.trim()) === NodeFS.realpathSync(root);
  const store = ownCheckout ? null : gitRepository(root);
  const prefix = store === null ? ["-C", root] : [`--git-dir=${store}`, `--work-tree=${root}`];
  if (git([...prefix, "cat-file", "-e", `${upstreamSha}^{commit}`]).status !== 0) {
    const shallow = git([...prefix, "rev-parse", "--is-shallow-repository"]);
    if (shallow.stdout.trim() === "true") return null;
    throw new Error(`Upstream target ${upstreamSha} is not in the Git store; fetch upstream.`);
  }

  let output: string;
  if (store === null) {
    const diff = git([...prefix, ...args]);
    if (diff.status !== 0) throw new Error(diff.stderr);
    output = diff.stdout;
  } else {
    // A jj workspace without .git has no Git index of its own: diff against a scratch index
    // holding the upstream tree, so every guarded working-tree file is read and compared.
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-touchpoints-"));
    try {
      const env = { GIT_INDEX_FILE: NodePath.join(scratch, "index") };
      const read = git([...prefix, "read-tree", upstreamSha], env);
      if (read.status !== 0) throw new Error(read.stderr);
      const diff = git([...prefix, ...args], env);
      if (diff.status !== 0) throw new Error(diff.stderr);
      output = diff.stdout;
    } finally {
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  }

  const changed = new Map<string, number>();
  for (const line of output.split("\n").filter(Boolean)) {
    const [added, deleted, file] = line.split("\t");
    if (file === undefined || added === "-" || deleted === "-")
      throw new Error(`Unexpected git diff --numstat line: ${line}`);
    const lines = Number(added) + Number(deleted);
    if (lines > 0) changed.set(file, lines);
  }
  return changed;
}

export function evaluateSourceTouchpoint(
  entry: SourceTouchpoint,
  changedLines: number,
  slack: number,
): string | null {
  if (changedLines > entry.maxChangedLines)
    return `${entry.path}: ${changedLines} changed lines vs upstream exceeds maxChangedLines=${entry.maxChangedLines} (+${changedLines - entry.maxChangedLines}). Keep new fork logic in a fork-owned module with only a thin hook here, or update ${SOURCE_MANIFEST} if an upstream merge or unavoidable hook raised the baseline.`;
  if (changedLines < entry.maxChangedLines - slack)
    return `${entry.path}: ${changedLines} changed lines is below maxChangedLines=${entry.maxChangedLines} (slack ${slack}); tighten maxChangedLines to ${changedLines} in ${SOURCE_MANIFEST}.`;
  return null;
}

/**
 * Upstream test files only shrink: a file outside the baseline must stay as upstream wrote it,
 * and a baseline file may not grow; one that shrank or was restored tightens the baseline.
 */
export function evaluateTestTouchpoints(
  baseline: Readonly<Record<string, number>>,
  measured: ReadonlyMap<string, number>,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  for (const [file, lines] of measured) {
    if (!isUpstreamTestFile(file)) continue;
    const sibling = file.replace(/\.test\.(tsx?)$/, ".fork.test.$1");
    const ceiling = baseline[file];
    if (ceiling === undefined)
      problems.push(
        `${file}: the fork now modifies this upstream test file (${lines} changed lines). Put fork test cases in a sibling ${sibling} instead, copying the harness helpers they need.`,
      );
    else if (lines > ceiling)
      problems.push(
        `${file}: ${lines} changed lines vs upstream exceeds its ceiling of ${ceiling} (+${lines - ceiling}). Put new fork test cases in ${sibling} instead of expanding this upstream test file.`,
      );
    else if (lines < ceiling)
      problems.push(
        `${file}: ${lines} changed lines is below its ceiling of ${ceiling}; tighten it to ${lines} in ${TEST_BASELINE}.`,
      );
  }
  for (const file of Object.keys(baseline))
    if (!measured.has(file))
      problems.push(`${file}: no longer differs from upstream; remove it from ${TEST_BASELINE}.`);
  return problems;
}

/**
 * Re-measures every ceiling against the receipt's upstream target, for after an upstream merge
 * moves it. Review the diff: a ceiling that rose must be one the merge moved, not new fork code.
 */
function rebaseline(root: string): void {
  const manifest = readSourceManifest(root);
  const measured = measureTouchpoints(
    root,
    upstreamTarget(root),
    manifest.files.map((entry) => entry.path),
  );
  if (measured === null) throw new Error("The upstream target is missing from a shallow clone.");
  const files = manifest.files.map((entry) => ({
    ...entry,
    maxChangedLines: measured.get(entry.path) ?? 0,
  }));
  const tests = Object.fromEntries(
    [...measured].filter(([file]) => isUpstreamTestFile(file)).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const write = (file: string, value: unknown) =>
    NodeFS.writeFileSync(NodePath.join(root, file), `${JSON.stringify(value, null, 2)}\n`);
  write(SOURCE_MANIFEST, { ...manifest, files });
  write(TEST_BASELINE, { ...readTestBaseline(root), files: tests });
}

if (import.meta.main) {
  const [command, root = process.cwd()] = process.argv.slice(2);
  try {
    if (command !== "rebaseline")
      throw new Error("usage: fork-touchpoint-ratchet.ts rebaseline [repository]");
    rebaseline(root);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
