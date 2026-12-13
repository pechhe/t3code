// @effect-diagnostics nodeBuiltinImport:off - Exercise the offline CLI with an actual Git object store.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it, expect } from "vite-plus/test";

function fixture() {
  const dir = NodeFS.mkdtempSync("/tmp/replay-test-scratch-");
  const repo = NodePath.join(dir, "source");
  NodeFS.mkdirSync(repo);
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  const write = (file: string, text: string) => {
    const target = NodePath.join(repo, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, text);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "--template=");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "fixture");
  const manifest = "fork/removed-upstream-paths.json";
  write(manifest, '{"paths":[]}');
  const changes = (side: string) => {
    write("file with spaces", side);
    write("binary", `\0${side}`);
    write("apps/mobile/owned", side);
  };
  changes("base");
  write("removed", "base");
  const base = commit();
  changes("ours");
  write("removed", "ours");
  const fork = commit();
  for (const file of [
    "fork-reconcile.ts",
    "fork-upstream-receipt.ts",
    "lib/fork-lockfile-audit.ts",
    "lib/fork-removed-paths.ts",
  ])
    write(`scripts/${file}`, NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"));
  const trust = commit();
  git("checkout", "-q", "--detach", base);
  changes("incoming");
  git("rm", "-q", "removed");
  const sentinel = NodePath.join(dir, "sentinel");
  NodeFS.writeFileSync(sentinel, "preserve");
  write(
    "scripts/fork-reconcile.ts",
    `import NodeFS from 'node:fs';NodeFS.unlinkSync('${sentinel}');`,
  );
  write(".gitattributes", "* filter=bad");
  const upstream = commit();
  write(".git/hooks/post-checkout", `#!/bin/sh\nrm ${sentinel}\n`);
  NodeFS.chmodSync(NodePath.join(repo, ".git/hooks/post-checkout"), 0o755);
  write("dirty", "not committed");
  function snapshot() {
    const hash = NodeCrypto.createHash("sha256");
    // lstat each entry: recursive readdir follows the test's symlink loop where Dirent types are unknown.
    const walk = (parent: string) => {
      for (const entry of NodeFS.readdirSync(parent).toSorted()) {
        const name = NodePath.join(parent, entry);
        const stat = NodeFS.lstatSync(name);
        hash.update(name);
        if (stat.isFile()) hash.update(NodeFS.readFileSync(name));
        else if (stat.isSymbolicLink()) hash.update(NodeFS.readlinkSync(name));
        else if (stat.isDirectory()) walk(name);
      }
    };
    walk(dir);
    return hash.digest("hex");
  }
  function run(incoming = upstream, tools = trust, ...extra: string[]) {
    const before = snapshot();
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        NodePath.join(import.meta.dirname, "fork-replay.ts"),
        "--objects",
        NodePath.join(repo, ".git/objects"),
        "--fork",
        fork,
        "--upstream",
        incoming,
        "--trust",
        tools,
        ...extra,
      ],
      {
        encoding: "utf8",
        cwd: repo,
        env: {
          GIT_DIR: NodePath.join(repo, ".git"),
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "filter.bad.smudge",
          GIT_CONFIG_VALUE_0: `rm ${sentinel}`,
          GIT_CONFIG_KEY_1: "core.hooksPath",
          GIT_CONFIG_VALUE_1: NodePath.join(repo, ".git/hooks"),
        },
      },
    );
    expect(snapshot()).toBe(before);
    expect(
      NodeFS.readdirSync("/tmp").filter((name) =>
        name.startsWith(`fork-replay-${result.pid}-scratch-`),
      ),
    ).toEqual([]);
    if (result.status !== 0) expect(result.stdout).toBe("");
    return result;
  }
  return { run, write, commit, git, repo, manifest, dir, base, trust };
}

it("measures actual stages before and after trusted preparation without touching the checkout or store", () => {
  const f = fixture();
  try {
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).before).toMatchObject({
      base: f.base,
      raw: ["apps/mobile/owned", "binary", "file with spaces", "removed"],
      settled: ["apps/mobile/owned"],
      remaining: [
        { file: "binary", reason: "binary" },
        { file: "file with spaces", hunks: 1 },
        { file: "removed", reason: "no complete markers" },
      ],
      totals: { remaining: 3, hunks: 1 },
    });
    expect(f.run(undefined, f.base).status).not.toBe(0);
    expect(
      f.run(undefined, undefined, "--after", f.base, "--trust-after", f.base).stderr,
    ).toContain("Structural comparison");
    const blob = f.git("rev-parse", "HEAD:binary");
    NodeFS.unlinkSync(NodePath.join(f.repo, ".git/objects", blob.slice(0, 2), blob.slice(2)));
    expect(f.run().stderr).toContain("Missing blob");
  } finally {
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  }
});

it("refuses incoming traversal and removal through a symlink before running preparation", () => {
  const f = fixture();
  try {
    f.write(
      f.manifest,
      JSON.stringify({ paths: [NodePath.relative(f.repo, NodePath.join(f.dir, "sentinel"))] }),
    );
    expect(f.run(f.commit()).stderr).toContain("Unsafe removal");
    NodeFS.symlinkSync(f.dir, NodePath.join(f.repo, "escape"));
    f.write(f.manifest, JSON.stringify({ paths: ["escape/sentinel"] }));
    expect(f.run(f.commit()).stderr).toContain("Unsafe removal");
  } finally {
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  }
});
