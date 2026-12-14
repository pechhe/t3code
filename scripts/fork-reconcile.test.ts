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
  renumberMigrations,
  requireRepositoryNode,
} from "./fork-reconcile.ts";
import { globMatcher, removedPathFiles, removedUpstreamPaths } from "./lib/fork-removed-paths.ts";

const REPOSITORY_ROOT = NodePath.resolve(import.meta.dirname, "..");
const lockfile = (version: string) => `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      example:
        specifier: ^1.0.0
        version: ${version}
`;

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
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
  const remove = (file: string) => NodeFS.rmSync(NodePath.join(dir, file));
  const cli = (...args: string[]) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "fork-reconcile.ts"), args[0]!, dir, ...args.slice(1)],
      { encoding: "utf8" },
    );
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
    read,
    remove,
    cli,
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
  const audit = NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "fork-reconcile.ts"),
      "audit",
      workspace,
      "--json",
      "--strict",
    ],
    { encoding: "utf8" },
  );
  expect(JSON.parse(audit)).toMatchObject({
    merge,
    rev: expect.not.stringMatching(`^${candidate}$`),
    conflictedFiles: [{ path: "conflict.ts", droppedUpstreamChange: false }],
    forkDeltaGrowth: [],
    lockfileDowngrades: [],
  });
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
    for (const file of ["conflict.ts", ".repos/lib/a.ts"]) f.write(file, `${name}\n`);
    const versions: Record<string, string> = { base: "1.0.0", upstream: "1.2.0", fork: "1.4.0" };
    f.write("pnpm-lock.yaml", lockfile(versions[name]!));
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

  const prepared = f.cli("prepare-merge");
  expect(prepared.status).toBe(0);
  expect(prepared.stdout.trim().split("\n")).toEqual([
    "dropped apps/web/test/render.tsx",
    "upstream .repos/lib/a.ts",
    "upstream .repos/lib/gone.ts",
    "upstream pnpm-lock.yaml",
    `catalog ${catalog}`,
  ]);
  expect(prepared.stderr).toContain("Decision #6796");
  expect(prepared.stderr).toContain("importers/./dependencies: example 1.4.0 → 1.2.0");
  expect(prepared.stderr).toContain("Catalog left conflicted");
  expect(f.git("diff", "--name-only", "--diff-filter=U").split("\n")).toEqual([
    "apps/marketing/src/i18n/de.ts",
    "apps/mobile/src/i18n/translations/de.json",
    "conflict.ts",
  ]);
  expect([read(".repos/lib/a.ts"), read("pnpm-lock.yaml"), read(".repos/lib/clean.ts")]).toEqual([
    "upstream\n",
    lockfile("1.2.0"),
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
  for (const file of f.git("diff", "--name-only", "--diff-filter=U").split("\n"))
    f.git("checkout", upstream, "--", file);
  f.commit();
  const audit = f.cli("audit", "--json");
  expect(audit.status).toBe(1);
  expect(JSON.parse(audit.stdout)).toMatchObject({
    conflictedFiles: [{ path: "apps/marketing/src/i18n/de.ts" }, { path: "conflict.ts" }],
    lockfileDowngrades: [{ name: "example", base: "1.0.0", theirs: "1.2.0" }],
  });
});

it("audits a clean Git merge at an explicit revision, not at the checked-out head", () => {
  using f = fixture();
  const base = f.git("rev-parse", `${f.fork}^`);
  f.git("checkout", "--detach", base);
  f.write("unrelated.ts", "upstream addition\n");
  const upstreamTarget = f.commit();
  f.git("checkout", "--detach", f.fork);
  f.git("merge", "--no-edit", upstreamTarget);
  const merge = f.git("rev-parse", "HEAD");
  f.git("checkout", "--detach", f.upstream);

  const result = f.cli("audit", "--rev", merge, "--json", "--strict");
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({
    rev: merge,
    merge,
    forkBase: f.fork,
    upstreamTarget,
    upstreamBase: base,
    conflictedFiles: [],
    forkDeltaGrowth: [],
    lockfileDowngrades: [],
  });
  expect(f.git("rev-parse", "HEAD")).toBe(f.upstream);
});

it.each(["dropped", "growth", "lockfile"])("audits %s in a reconciliation commit", (scenario) => {
  using f = fixture();
  const overThreshold = Array.from({ length: 16 }, (_, index) => `line ${index}\n`).join("");
  const upstreamBase = f.git("rev-parse", `${f.fork}^`);
  f.write("pnpm-lock.yaml", lockfile("1.4.0"));
  f.write("fork/removed-upstream-paths.json", '{"paths":["removed.ts"]}');
  f.write("existing.ts", "fork-only line\n");
  const forkBase = f.commit();
  f.git("merge", "--no-edit", "-X", scenario === "dropped" ? "ours" : "theirs", f.upstream);
  const merge = f.git("rev-parse", "HEAD");
  if (scenario === "growth") {
    f.write("existing.ts", `fork-only line\n${overThreshold}`);
    f.write("grew.test.ts", overThreshold);
    f.write("threshold.ts", overThreshold.split("\n").slice(1).join("\n"));
    f.write("fork/record.ts", overThreshold);
    f.write(".repos/vendor.ts", overThreshold);
    f.write("apps/web/src/i18n/translations/generated.ts", overThreshold);
    f.write("removed.ts", overThreshold);
  } else if (scenario === "lockfile") {
    f.write("pnpm-lock.yaml", lockfile("1.2.0"));
  }
  const rev = scenario === "dropped" ? merge : f.commit();
  const regular = f.cli("audit", "--json");
  expect(regular.status).toBe(scenario === "lockfile" ? 1 : 0);
  expect(regular.stderr).toBe("");
  expect(JSON.parse(regular.stdout)).toEqual({
    rev,
    merge,
    forkBase,
    upstreamTarget: f.upstream,
    upstreamBase,
    conflictedFiles: [
      {
        path: "conflict.ts",
        upstreamCommits: [{ commit: f.upstream, subject: "fixture" }],
        upstreamDelta: 2,
        candidateDelta: scenario === "dropped" ? 0 : 2,
        droppedUpstreamChange: scenario === "dropped",
      },
    ],
    forkDeltaGrowth:
      scenario === "growth"
        ? [
            { path: "existing.ts", before: 1, after: 17, growth: 16 },
            { path: "grew.test.ts", before: 0, after: 16, growth: 16 },
          ]
        : [],
    lockfileDowngrades:
      scenario === "lockfile"
        ? [
            {
              path: "importers/./dependencies",
              name: "example",
              ours: "1.4.0",
              candidate: "1.2.0",
              theirs: null,
              base: null,
            },
          ]
        : [],
  });
  const strict = f.cli("audit", "--strict");
  expect(strict.status).toBe(1);
  expect(strict.stdout).toContain(
    scenario === "dropped"
      ? "potentially dropped upstream change"
      : scenario === "growth"
        ? "grew.test.ts: 0 → 16"
        : "Lockfile downgrades (1)",
  );
});

it.each(["modify", "delete", "clean"])(
  "settles only the conflicted durations manifest (upstream %s)",
  (change) => {
    using f = fixture();
    const path = "tests/durations.json";
    const other = "tests/durations-copy.json";
    f.write("fork/removed-upstream-paths.json", '{"paths": []}');
    f.write(path, "base\n");
    f.write(other, "base\n");
    const base = f.commit();
    if (change === "modify") f.write(path, "upstream\n");
    else if (change === "delete") f.remove(path);
    f.write(other, "upstream\n");
    const upstream = f.commit();
    f.git("checkout", "--detach", base);
    f.write(path, "fork\n");
    f.write(other, "fork\n");
    f.commit();
    expect(() => f.git("merge", "--no-edit", upstream)).toThrow();

    expect(prepareMerge(f.dir).upstreamSide).toEqual(change === "clean" ? [] : [path]);
    expect(f.git("diff", "--name-only", "--diff-filter=U")).toBe(other);
    if (change === "delete") {
      expect(f.git("diff", "--cached", "--name-status", "--", path)).toBe(`D\t${path}`);
      expect(NodeFS.existsSync(NodePath.join(f.dir, path))).toBe(false);
    } else {
      const expected = change === "clean" ? "fork" : "upstream";
      expect(f.git("show", `:0:${path}`)).toBe(expected);
      expect(f.read(path)).toBe(`${expected}\n`);
    }
  },
);

it("takes upstream mobile conflicts except per-key catalogs and protected fork shims", () => {
  using f = fixture();
  const shims = [
    "apps/mobile/src/components/ui/AppSymbol.android.tsx",
    "apps/mobile/src/features/layout/workspace/workspace-selection-store.test.ts",
    "apps/mobile/src/state/use-thread-composer-state.ts",
    "apps/mobile/test/stubs/direct.ts",
    "apps/mobile/test/stubs/nested/one.ts",
    "apps/mobile/uniwind-types.d.ts",
    "apps/mobile/vite.config.ts",
  ];
  const generated = [
    "apps/mobile/clerk-theme.json",
    "apps/mobile/generated-uniwind-default-theme-variables.json",
    "apps/mobile/generated-uniwind-theme-names.json",
    "apps/mobile/generated-uniwind-themes.css",
  ];
  const ordinary = "apps/mobile/src/[ordinary].ts";
  const clean = "apps/mobile/src/clean.ts";
  const catalog = "apps/mobile/src/i18n/translations/en.json";
  const paths = [...shims, ...generated, ordinary];
  f.write("fork/removed-upstream-paths.json", '{"paths": []}');
  for (const path of [...paths, clean]) f.write(path, "base\n");
  f.write(catalog, '{"a":"base","b":"base"}');
  const base = f.commit();
  for (const path of paths) f.write(path, "upstream\n");
  f.remove(generated[0]!);
  f.write(catalog, '{"a":"upstream","b":"base"}');
  const upstream = f.commit();
  f.git("checkout", "--detach", base);
  for (const path of [...paths, clean]) f.write(path, "fork\n");
  f.write(catalog, '{"a":"base","b":"fork"}');
  f.commit();
  const merge = () => expect(() => f.git("merge", "--no-edit", upstream)).toThrow();
  merge();

  expect(prepareMerge(f.dir)).toMatchObject({
    generatedMobile: generated,
    unmergedShims: shims,
    upstreamSide: [ordinary],
    mergedCatalogs: [catalog],
  });
  expect(f.git("diff", "--name-only", "--diff-filter=U").split("\n")).toEqual(shims);
  expect(f.git("ls-files", "--", generated[0]!)).toBe("");
  expect(NodeFS.existsSync(NodePath.join(f.dir, generated[0]!))).toBe(false);
  for (const path of [...generated.slice(1), ordinary]) {
    expect(f.git("show", `:0:${path}`)).toBe("upstream");
    expect(f.read(path)).toBe("upstream\n");
  }
  expect(f.read(clean)).toBe("fork\n");
  expect(JSON.parse(f.git("show", `:0:${catalog}`))).toEqual({ a: "upstream", b: "fork" });

  f.git("merge", "--abort");
  merge();
  const result = f.cli("prepare-merge");
  expect(result.status).toBe(0);
  for (const path of generated)
    expect(result.stdout).toContain(`generated mobile (upstream) ${path}`);
  expect(result.stdout).toContain("vp run --filter @t3tools/mobile generate");
  for (const path of shims)
    expect(result.stderr).toContain(`Fork mobile shim left conflicted: ${path}`);
});

const MIGRATIONS = "apps/server/src/persistence/Migrations";
const MANIFEST = `${MIGRATIONS}.ts`;

function migrationFixture(options?: {
  readonly loaderConflict?: boolean;
  readonly runtime?: "clean" | "conflict";
  readonly extra?: "alias" | "path" | "unregistered";
  readonly duplicate?: boolean;
  readonly rename?: boolean;
  readonly alias?: boolean;
  readonly changed?: "upstream" | "fork" | "missing" | "clean";
  readonly unsafe?: string;
}) {
  const f = fixture();
  const manifest = (names: string[], loader: string, alias = "") => {
    const rows = names.map((name, i) => ({
      id: i + 1,
      name,
      file: `00${i + 1}_${name === "ForkB" ? "B" : name}.ts`,
      ident: `Migration000${i + 1}`,
    }));
    return [
      ...rows.map(({ ident, file }) => `import ${ident} from "./Migrations/${file}";`),
      "",
      "const migrationEntries = [",
      "  // Keep the first schema stable.",
      ...rows.map(({ id, name, ident }) => `  [${id}, "${name}", ${ident}],`),
      "] as const;",
      "",
      alias,
      "export const migrationManifest = migrationEntries.map(([id, name]) => [id, name]);",
      `export const loader = "${loader}";`,
      "const FIRST_V2_MIGRATION_ID = 55;",
      "export const validation = true;",
      "export const report = true;",
      "export const run = true;",
      "export const progress = true;",
      "export const preflight = true;",
      "",
    ].join("\n");
  };
  f.write("fork/removed-upstream-paths.json", '{"paths": []}');
  f.write(MANIFEST, manifest(["A", "B"], "base"));
  f.write(`${MIGRATIONS}/001_A.ts`, "A\n");
  f.write(`${MIGRATIONS}/002_B.ts`, "B\n");
  const base = f.commit();
  f.write(
    MANIFEST,
    manifest(
      ["A", options?.rename ? "Renamed" : "B", "C", "D"],
      options?.loaderConflict ? "upstream" : "base",
    ),
  );
  if (options?.runtime) {
    const runtime = f.read(MANIFEST).replace("validation = true", "validation = false");
    f.write(MANIFEST, runtime);
  }
  if (options?.extra === "alias")
    f.write(
      MANIFEST,
      f.read(MANIFEST) + 'const earlierMigrationNames = new Map([\n  [2, ["OldB"]],\n]);\n',
    );
  if (options?.extra === "unregistered") f.write(`${MIGRATIONS}/005_Unknown.ts`, "unknown");
  if (options?.extra === "path")
    f.write(`${MIGRATIONS}/004_D.test.ts`, 'import D from "./004_D.ts";');
  if (options?.changed === "upstream" || options?.changed === "clean")
    f.write(`${MIGRATIONS}/001_A.ts`, "changed upstream A\n");
  if (options?.changed === "missing") f.remove(`${MIGRATIONS}/001_A.ts`);
  if (options?.rename) {
    f.remove(`${MIGRATIONS}/002_B.ts`);
    f.write(`${MIGRATIONS}/002_Renamed.ts`, "B\n");
  }
  f.write(`${MIGRATIONS}/003_C.ts`, "upstream C\n");
  f.write(`${MIGRATIONS}/004_D.ts`, "upstream D\n");
  f.write(
    `${MIGRATIONS}/003_C.test.ts`,
    [
      "run({ toMigrationInclusive: 2 });",
      "run({ toMigrationInclusive: 3 });",
      "run({ otherwiseToMigrationInclusive: 3 });",
      "",
    ].join("\n"),
  );
  if (options?.unsafe)
    f.write(`${MIGRATIONS}/004_D.test.ts`, `run({ toMigrationInclusive: ${options.unsafe} });\n`);
  if (options?.changed === "clean") {
    f.write(MANIFEST, manifest(["A", "B"], "base"));
    for (const file of ["003_C.ts", "003_C.test.ts", "004_D.ts"]) f.remove(`${MIGRATIONS}/${file}`);
  }
  const upstream = f.commit();
  f.git("checkout", "--detach", base);
  const forkManifest = manifest(
    ["A", options?.alias ? "ForkB" : "B"],
    "base",
    options?.alias
      ? 'const earlierMigrationNames: ReadonlyMap<number, readonly string[]> = new Map([\n  // Released name.\n  [3, ["B"]],\n]);\n'
      : "",
  )
    .replace(
      "validation = true",
      options?.runtime === "conflict" ? "validation = custom" : "validation = true",
    )
    .replace("002_B.ts", "003_B.ts")
    .replace("const migrationEntries", "const upstreamEntries")
    .replace(
      "] as const;",
      "] as const;\nconst migrationEntries = withPeachMigrations(upstreamEntries);",
    );
  f.write(MANIFEST, forkManifest);
  const tail = options?.duplicate ? "C" : "Tail";
  f.write(
    "apps/server/src/persistence/PeachMigrations.ts",
    `import Migration0002 from "./Migrations/002_Fork.ts";
import Migration0004 from "./Migrations/004_${tail}.ts";

const peachEntries = [
  [2, "Fork", Migration0002],
  [4, "${tail}", Migration0004],
] as const;
`,
  );
  f.remove(`${MIGRATIONS}/002_B.ts`);
  f.write(`${MIGRATIONS}/002_Fork.ts`, "fork\n");
  f.write(`${MIGRATIONS}/003_B.ts`, "B\n");
  f.write(`${MIGRATIONS}/004_${tail}.ts`, "fork tail\n");
  f.write(
    "fork/migrations.lock",
    ["001_A", "002_Fork", "003_B", `004_${tail}`]
      .map(
        (file) =>
          `${f.git("hash-object", `${MIGRATIONS}/${file}.ts`)} ${file}.ts ${options?.alias && file === "003_B" ? "ForkB B" : file.slice(4)}\n`,
      )
      .join(""),
  );
  if (options?.changed === "fork") f.write(`${MIGRATIONS}/003_B.ts`, "changed fork B\n");
  f.commit();
  return { ...f, base, upstream, forkManifest };
}

const ADDED_MIGRATIONS = [
  {
    name: "C",
    upstreamId: 3,
    forkId: 5,
    cutoffRewrites: [
      { from: 2, to: 4 },
      { from: 3, to: 5 },
    ],
  },
  { name: "D", upstreamId: 4, forkId: 6, cutoffRewrites: [] },
];

it.each(["prepare", "prepare CLI", "standalone"])(
  "appends and renumbers incoming migrations in manifest order (%s)",
  (mode) => {
    using f = migrationFixture({ alias: true });
    if (mode !== "standalone") {
      expect(() => f.git("merge", "--no-edit", f.upstream)).toThrow();
      expect(f.git("diff", "--name-only", "--diff-filter=U")).toBe(MANIFEST);
      expect(f.git("show", `:0:${MIGRATIONS}/003_C.ts`)).toBe("upstream C");
    }
    if (mode === "prepare") {
      expect(prepareMerge(f.dir)).toMatchObject({
        renumberedMigrations: ADDED_MIGRATIONS,
        migrationWarning: null,
      });
    } else {
      const result =
        mode === "prepare CLI"
          ? f.cli("prepare-merge")
          : f.cli("renumber-migrations", "--upstream", f.upstream);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        "migration C: upstream 3 → fork 5 (test cutoffs: 2 → 4, 3 → 5)",
      );
      expect(result.stdout).toContain("migration D: upstream 4 → fork 6");
    }

    const expected = f.forkManifest
      .replace(
        'import Migration0002 from "./Migrations/003_B.ts";\n',
        'import Migration0002 from "./Migrations/003_B.ts";\nimport Migration0003 from "./Migrations/005_C.ts";\nimport Migration0004 from "./Migrations/006_D.ts";\n',
      )
      .replace(
        "] as const;",
        '  [3, "C", Migration0003],\n  [4, "D", Migration0004],\n] as const;',
      );
    expect(f.read(MANIFEST)).toBe(expected);
    expect(f.git("show", `:0:${MANIFEST}`)).toBe(expected.trim());
    expect(f.git("diff", "--name-only", "--diff-filter=U")).toBe("");
    expect(f.git("diff", "--cached", "--name-status", "--", MIGRATIONS).split("\n")).toEqual([
      `A\t${MIGRATIONS}/005_C.test.ts`,
      `A\t${MIGRATIONS}/005_C.ts`,
      `A\t${MIGRATIONS}/006_D.ts`,
    ]);
    for (const oldFile of ["003_C.ts", "003_C.test.ts", "004_D.ts"])
      expect(NodeFS.existsSync(NodePath.join(f.dir, MIGRATIONS, oldFile))).toBe(false);
    expect(f.git("show", `:0:${MIGRATIONS}/005_C.ts`)).toBe("upstream C");
    expect(f.git("show", `:0:${MIGRATIONS}/006_D.ts`)).toBe("upstream D");
    expect(f.git("show", `:0:${MIGRATIONS}/005_C.test.ts`).split("\n")).toEqual([
      "run({ toMigrationInclusive: 4 });",
      "run({ toMigrationInclusive: 5 });",
      "run({ otherwiseToMigrationInclusive: 3 });",
    ]);
    expect(f.git("diff")).toBe("");
    const staged = f.git("write-tree");
    expect(renumberMigrations(f.dir, f.upstream)).toEqual([]);
    expect(f.git("write-tree")).toBe(staged);
    f.commit();
    expect(renumberMigrations(f.dir, f.upstream)).toEqual([]);
    expect(f.git("status", "--porcelain")).toBe("");
  },
);

it.each(["clean", "conflict"] as const)(
  "prepares registration once but leaves %s runtime edits for review",
  (runtime) => {
    using f = migrationFixture({ runtime });
    expect(() => f.git("merge", "--no-edit", f.upstream)).toThrow();
    const stages = f.git("ls-files", "-u", "--", MANIFEST);
    expect(stages).not.toBe("");
    const prepared = prepareMerge(f.dir);
    expect(prepared.renumberedMigrations).toEqual(ADDED_MIGRATIONS);
    expect(prepared.migrationWarning).toContain("runtime remains unmerged");
    const work = f.read(MANIFEST);
    expect(work).toContain("006_D.ts");
    expect(work).toContain("validation = false");
    expect(work.includes("<<<<<<< ")).toBe(runtime === "conflict");
    expect(f.git("ls-files", "-u", "--", MANIFEST)).toBe(stages);
    const index = f.git("ls-files", "--stage");
    expect(f.cli("prepare-merge").status).toBe(0);
    expect(f.git("ls-files", "--stage")).toBe(index);
    expect(f.read(MANIFEST)).toBe(work);
    const reviewed =
      work.slice(0, work.indexOf("const FIRST_V2_MIGRATION_ID")) +
      "const FIRST_V2_MIGRATION_ID = 55;\nexport const validation = reviewed;";
    f.write(MANIFEST, reviewed);
    f.git("add", MANIFEST);
    const tree = f.git("write-tree");
    expect(prepareMerge(f.dir).migrationWarning).toBeNull();
    expect(f.git("write-tree")).toBe(tree);
    expect(f.read(MANIFEST)).toBe(reviewed);
  },
);

it("refuses to drop migration files using the removed-paths list", () => {
  using f = migrationFixture();
  const path = `${MIGRATIONS}/001_A.ts`;
  expect(() => dropUpstreamRemovals(f.dir, [path])).toThrow("Cannot drop a migration");
  expect(f.git("status", "--porcelain")).toBe("");
});

it.each([
  ["upstream aliases", { extra: "alias" }, "aliases require manual review"],
  ["path-dependent tests", { extra: "path" }, "path-dependent test"],
  ["unregistered addition", { extra: "unregistered" }, "Unexpected migration change"],
  ["changed upstream body", { changed: "upstream" }, "historical upstream migration"],
  ["missing upstream body", { changed: "missing" }, "historical upstream migration"],
  ["changed fork body", { changed: "fork" }, "Peach migration 003_B"],
  ["unsupported cutoff", { unsafe: "23" }, "Unsafe toMigrationInclusive"],
  ["expression cutoff", { unsafe: "4 - 1" }, "Unsafe toMigrationInclusive"],
  ["dynamic cutoff", { unsafe: "last" }, "Unsafe toMigrationInclusive"],
  ["non-entry edits", { loaderConflict: true }, "outside migration imports and entries"],
  ["same-name additions", { duplicate: true }, "Both sides added migration C"],
  [
    "unacknowledged upstream renames",
    { rename: true },
    "Upstream removed or renamed existing migration B",
  ],
] as const)("refuses %s without changing the tree or index", (_, options, diagnostic) => {
  using f = migrationFixture(options);
  expect(() => f.git("merge", "--no-edit", f.upstream)).toThrow();
  expect(f.git("diff", "--name-only", "--diff-filter=U")).toContain(MANIFEST);
  const state = () => [
    f.git("ls-files", "--stage"),
    f.git("status", "--porcelain"),
    f.read(MANIFEST),
    f.read("fork/migrations.lock"),
    ...NodeFS.readdirSync(NodePath.join(f.dir, MIGRATIONS)).map((file) => [
      file,
      f.read(`${MIGRATIONS}/${file}`),
    ]),
  ];
  const before = state();
  const prepared = f.cli("prepare-merge");
  expect(prepared.status).toBe(1);
  expect(prepared.stderr).toContain(`Migration review required:`);
  expect(prepared.stderr).toContain(diagnostic);
  expect(state()).toEqual(before);
  const standalone = f.cli("renumber-migrations");
  expect(standalone.status).toBe(1);
  expect(standalone.stderr).toContain(diagnostic);
  expect(state()).toEqual(before);
});

it("reports historical edits even after a clean Git merge", () => {
  using f = migrationFixture({ changed: "clean" });
  f.git("merge", "--no-commit", "--no-ff", f.upstream);
  const state = () => [
    f.git("ls-files", "--stage"),
    f.git("diff"),
    f.read(`${MIGRATIONS}/001_A.ts`),
    f.read(MANIFEST),
    f.read("fork/migrations.lock"),
  ];
  const before = state();
  const prepared = f.cli("prepare-merge");
  expect(prepared.status).toBe(1);
  expect(prepared.stderr).toContain("historical upstream migration");
  expect(state()).toEqual(before);
});

it("leaves a clean checkout unchanged when the fork already has all upstream migration names", () => {
  using f = migrationFixture({ alias: true });
  expect(renumberMigrations(f.dir, f.base)).toEqual([]);
  expect(f.git("status", "--porcelain")).toBe("");
});

it("does not overwrite an untracked migration destination or stage a partial result", () => {
  using f = migrationFixture();
  const path = `${MIGRATIONS}/006_D.ts`;
  f.write(path, "local D\n");
  expect(() => renumberMigrations(f.dir, f.upstream)).toThrow(
    `Migration path contains local or conflicting changes: ${path}`,
  );
  expect(f.read(path)).toBe("local D\n");
  expect(f.git("status", "--porcelain")).toBe(`?? ${path}`);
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
