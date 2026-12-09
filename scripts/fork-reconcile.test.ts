// @effect-diagnostics nodeBuiltinImport:off - Real Git and jj fixtures for updater checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import {
  conflictFiles,
  dropUpstreamRemovals,
  prepareMerge,
  reconciliationFiles,
  requireRepositoryNode,
} from "./fork-reconcile.ts";
import { globMatcher, removedPathFiles, removedUpstreamPaths } from "./lib/fork-removed-paths.ts";

const REPOSITORY_ROOT = NodePath.resolve(import.meta.dirname, "..");

function fixture() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-reconcile-scratch"));
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "3",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Fixture",
        GIT_CONFIG_KEY_1: "user.email",
        GIT_CONFIG_VALUE_1: "fixture@example.invalid",
        GIT_CONFIG_KEY_2: "commit.gpgsign",
        GIT_CONFIG_VALUE_2: "false",
      },
    }).trim();
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), content);
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--initial-branch=main");
  write("package.json", JSON.stringify({ engines: { node: process.versions.node } }));
  write("conflict.ts", "base\n");
  const base = commit();
  write("conflict.ts", "upstream\n");
  write("upstream-only.ts", "upstream\n");
  const upstream = commit();
  git("checkout", "--detach", base);
  write("conflict.ts", "fork\n");
  const fork = commit();
  return {
    dir,
    git,
    write,
    commit,
    fork,
    upstream,
    [Symbol.dispose]() {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("reports conflicts without changing the working tree, index or branch", () => {
  using f = fixture();
  f.write("untracked", "leave me\n");
  const before = [
    f.git("status", "--porcelain"),
    f.git("rev-parse", "HEAD"),
    NodeFS.readFileSync(NodePath.join(f.dir, ".git/index")),
  ];
  expect(conflictFiles(f.dir, f.fork, f.upstream)).toEqual(["conflict.ts"]);
  const printed = NodeChildProcess.execFileSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "fork-reconcile.ts"), f.fork, f.upstream, f.dir],
    { encoding: "utf8" },
  );
  expect(printed.trim()).toBe("conflict.ts");
  expect([
    f.git("status", "--porcelain"),
    f.git("rev-parse", "HEAD"),
    NodeFS.readFileSync(NodePath.join(f.dir, ".git/index")),
  ]).toEqual(before);
  expect(conflictFiles(f.dir, f.fork, f.fork)).toEqual([]);
  expect(() => conflictFiles(f.dir, "missing", f.upstream)).toThrow();
});

it("selects a parent's chosen resolution and later edits, not upstream-only files, in a jj workspace without .git", () => {
  using f = fixture();
  try {
    f.git("merge", "--no-edit", f.upstream);
  } catch {
    /* Expected conflict. */
  }
  f.write("conflict.ts", "upstream\n");
  const merge = f.commit();
  f.write("adapted.ts", "reconciliation\n");
  const candidate = f.commit();
  expect(reconciliationFiles(f.dir, candidate)).toEqual({
    merge,
    rev: candidate,
    files: ["adapted.ts", "conflict.ts"],
  });
  NodeChildProcess.execFileSync("jj", ["git", "init", "--colocate"], { cwd: f.dir, stdio: "pipe" });
  const workspace = NodePath.join(f.dir, "workspace");
  NodeChildProcess.execFileSync("jj", ["workspace", "add", workspace, "-r", candidate], {
    cwd: f.dir,
    stdio: "pipe",
  });
  NodeFS.rmSync(NodePath.join(workspace, ".git"), { recursive: true, force: true });
  expect(NodeFS.existsSync(NodePath.join(workspace, ".git"))).toBe(false);
  NodeFS.writeFileSync(NodePath.join(workspace, "working-copy.ts"), "also reconciliation\n");
  expect(reconciliationFiles(workspace).files).toEqual([
    "adapted.ts",
    "conflict.ts",
    "working-copy.ts",
  ]);
  const printed = NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "check-changed.ts"),
      "--repo",
      workspace,
      "--reconcile",
      "--list",
    ],
    { encoding: "utf8" },
  );
  expect(printed.trim().split("\n")).toEqual(["adapted.ts", "conflict.ts", "working-copy.ts"]);
});

it("names the exact repository Node version before checks can run on another version", () => {
  using f = fixture();
  f.write("package.json", JSON.stringify({ engines: { node: "0.0.1" } }));
  expect(() => requireRepositoryNode(f.dir)).toThrow("require Node 0.0.1");
  f.write("package.json", JSON.stringify({ engines: { node: process.versions.node } }));
  expect(() => requireRepositoryNode(f.dir)).not.toThrow();
});

it("deletes a restored upstream path, and its test file, once the fork dropped them", () => {
  using f = fixture();
  f.write("apps/web/src/components/Kept.test.tsx", "export {};\n");
  f.write("apps/web/src/components/Kept.browser.test.tsx", "export {};\n");
  f.write("apps/web/test/render.tsx", "export {};\n");
  f.write("apps/web/src/components/Kept.browser.helper.tsx", "export {};\n");
  f.commit();
  const dropped = dropUpstreamRemovals(f.dir, removedUpstreamPaths(REPOSITORY_ROOT));
  expect(dropped).toEqual([
    "apps/web/src/components/Kept.browser.test.tsx",
    "apps/web/test/render.tsx",
  ]);
  expect(f.git("status", "--porcelain")).toBe(
    ["D  apps/web/src/components/Kept.browser.test.tsx", "D  apps/web/test/render.tsx"].join("\n"),
  );
  expect(removedPathFiles(f.dir, ["apps/web/src/components/Kept.browser.test.tsx"])).toEqual([]);
  expect(dropUpstreamRemovals(f.dir, ["apps/web/test/render.tsx"])).toEqual([]);
});

it("settles removed, vendored, lockfile and catalog conflicts mid-merge, leaving source conflicts", () => {
  using f = fixture();
  const catalog = "apps/web/src/i18n/translations/de.json";
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(f.dir, file), "utf8");
  const side = (name: string, catalogValue: unknown, brokenCatalog: string) => {
    for (const file of ["conflict.ts", ".repos/lib/a.ts", "pnpm-lock.yaml"])
      f.write(file, `${name}\n`);
    f.write("apps/marketing/src/i18n/de.ts", `export default "${name}";\n`);
    f.write(catalog, json(catalogValue));
    f.write("apps/mobile/src/i18n/translations/de.json", brokenCatalog);
  };
  f.write("fork/removed-upstream-paths.json", json({ paths: ["apps/web/test/render.tsx"] }));
  f.write("apps/web/test/render.tsx", "base\n");
  f.write(".repos/lib/gone.ts", "base\n");
  f.write(".repos/lib/clean.ts", "base\n");
  side("base", { a: "A", b: "B", c: "C", d: "D" }, json({ x: "X" }));
  const base = f.commit();
  f.write("apps/web/test/render.tsx", "upstream\n");
  NodeFS.rmSync(NodePath.join(f.dir, ".repos/lib/gone.ts"));
  side("upstream", { a: "A-up", b: "B", d: "D-up", e: "E-up" }, "{ not json\n");
  const upstream = f.commit();
  f.git("checkout", "--quiet", "--detach", base);
  NodeFS.rmSync(NodePath.join(f.dir, "apps/web/test/render.tsx"));
  f.write(".repos/lib/gone.ts", "fork\n");
  f.write(".repos/lib/clean.ts", "fork\n");
  side("fork", { a: "A-fork", b: "B-fork", c: "C", d: "D", f: "F-fork" }, json({ x: "Y" }));
  f.commit();
  expect(() => f.git("merge", "--no-edit", upstream)).toThrow();

  expect(prepareMerge(f.dir)).toEqual({
    dropped: ["apps/web/test/render.tsx"],
    upstream,
    upstreamSide: [".repos/lib/a.ts", ".repos/lib/gone.ts", "pnpm-lock.yaml"],
    mergedCatalogs: [catalog],
    unmergedCatalogs: ["apps/mobile/src/i18n/translations/de.json"],
  });
  expect(f.git("diff", "--name-only", "--diff-filter=U").split("\n")).toEqual([
    "apps/marketing/src/i18n/de.ts",
    "apps/mobile/src/i18n/translations/de.json",
    "conflict.ts",
  ]);
  expect([read(".repos/lib/a.ts"), read("pnpm-lock.yaml"), read(".repos/lib/clean.ts")]).toEqual([
    "upstream\n",
    "upstream\n",
    "fork\n",
  ]);
  expect(read(catalog)).toBe(json({ a: "A-up", b: "B-fork", d: "D-up", e: "E-up", f: "F-fork" }));
  for (const gone of [".repos/lib/gone.ts", "apps/web/test/render.tsx"]) {
    expect(NodeFS.existsSync(NodePath.join(f.dir, gone))).toBe(false);
    expect(f.git("ls-files", "--", gone)).toBe("");
  }
  expect(f.git("diff", "--cached", "--name-status", "--", ".repos", catalog)).toBe(
    ["M\t.repos/lib/a.ts", "D\t.repos/lib/gone.ts", `M\t${catalog}`].join("\n"),
  );
});

it("drops removed paths but resets nothing outside a merge", () => {
  using f = fixture();
  f.write("fork/removed-upstream-paths.json", JSON.stringify({ paths: ["apps/web/test/*.tsx"] }));
  f.write("apps/web/test/render.tsx", "restored\n");
  f.write("pnpm-lock.yaml", "fork\n");
  f.commit();
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "fork-reconcile.ts"), "prepare-merge", f.dir],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("dropped apps/web/test/render.tsx\n");
  expect(result.stderr).toContain("No Git merge in progress");
  expect(f.git("status", "--porcelain")).toBe("D  apps/web/test/render.tsx");
});

it("keeps the mobile unit-run browser test file, and reports a kept upstream path", () => {
  using f = fixture();
  f.write("apps/web/src/components/Restored.browser.test.ts", "export {};\n");
  const paths = removedUpstreamPaths(REPOSITORY_ROOT);
  expect(removedPathFiles(f.dir, paths)).toEqual([
    "apps/web/src/components/Restored.browser.test.ts",
  ]);
  expect(globMatcher("apps/web/**/*.browser.test.ts")("apps/mobile/src/x.browser.test.ts")).toBe(
    false,
  );
});
