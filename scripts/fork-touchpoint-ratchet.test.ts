// @effect-diagnostics nodeBuiltinImport:off - Measures the working tree against upstream.target.sha in Git and JJ workspaces.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateSourceTouchpoint,
  evaluateTestTouchpoints,
  isUpstreamTestFile,
  measureTouchpoints,
  readSourceManifest,
  readTestBaseline,
  upstreamTarget,
} from "./fork-touchpoint-ratchet.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const manifest = readSourceManifest(root);
const testBaseline = readTestBaseline(root);

describe("fork upstream-touchpoint ratchet", () => {
  it("caps source hotspots and asks for tightening below the slack", () => {
    const entry = { path: "apps/server/src/ws.ts", maxChangedLines: 100, reason: "router" };
    expect(evaluateSourceTouchpoint(entry, 100, 25)).toBeNull();
    expect(evaluateSourceTouchpoint(entry, 75, 25)).toBeNull();
    expect(evaluateSourceTouchpoint(entry, 101, 25)).toContain("exceeds maxChangedLines=100");
    expect(evaluateSourceTouchpoint(entry, 74, 25)).toContain("tighten maxChangedLines to 74");
  });

  it("refuses fork edits to a new upstream test file and lets baseline test diffs only shrink", () => {
    const baseline = { "apps/server/src/a.test.ts": 100 };
    const measure = (entries: Record<string, number>) => new Map(Object.entries(entries));
    expect(
      evaluateTestTouchpoints(baseline, measure({ "apps/server/src/a.test.ts": 100 })),
    ).toEqual([]);
    expect(
      evaluateTestTouchpoints(
        baseline,
        measure({ "apps/server/src/a.test.ts": 100, "apps/web/src/b.test.tsx": 3 }),
      ),
    ).toEqual([
      expect.stringContaining("Put fork test cases in a sibling apps/web/src/b.fork.test.tsx"),
    ]);
    expect(
      evaluateTestTouchpoints(baseline, measure({ "apps/server/src/a.test.ts": 101 })),
    ).toEqual([expect.stringContaining("exceeds its ceiling of 100 (+1)")]);
    expect(evaluateTestTouchpoints(baseline, measure({ "apps/server/src/a.test.ts": 99 }))).toEqual(
      [expect.stringContaining("tighten it to 99")],
    );
    expect(evaluateTestTouchpoints(baseline, measure({}))).toEqual([
      expect.stringContaining("remove it from fork/upstream-test-touchpoints.json"),
    ]);
    expect(
      ["x.fork.test.ts", "apps/mobile/x.test.ts", ".repos/x.test.ts", "x.test.tsx"].map(
        isUpstreamTestFile,
      ),
    ).toEqual([false, false, false, true]);
  });

  it("measures modified upstream test and listed source files in Git and jj workspaces without .git", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "touchpoint-ratchet-scratch"));
    try {
      const run = (command: string, ...args: string[]) =>
        NodeChildProcess.execFileSync(command, args, {
          cwd: dir,
          encoding: "utf8",
          stdio: "pipe",
          env: { ...process.env, GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid" },
        }).trim();
      const write = (file: string, content: string) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, file), content);
      };
      const files = ["a.test.ts", "src/b.test.tsx", "src/c.fork.test.ts", "apps/mobile/d.test.ts"];
      for (const file of [...files, "src/listed.ts", "src/unlisted.ts"]) write(file, "one\ntwo\n");
      run("git", "init", "--quiet", "--initial-branch=main");
      run("git", "add", ".");
      run(
        "git",
        "-c",
        "user.name=F",
        "-c",
        "user.email=f@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "-m",
        "upstream",
      );
      const upstream = run("git", "rev-parse", "HEAD");
      for (const file of [...files, "src/listed.ts", "src/unlisted.ts"])
        write(file, "one\nthree\nfour\n");
      write("src/added.test.ts", "fork\n");
      const expected = new Map([
        ["a.test.ts", 3],
        ["src/b.test.tsx", 3],
        ["src/listed.ts", 3],
      ]);
      expect(measureTouchpoints(dir, upstream, ["src/listed.ts"])).toEqual(expected);

      const alias = NodePath.join(dir, "checkout-alias");
      NodeFS.symlinkSync(dir, alias, "junction");
      expect(measureTouchpoints(alias, upstream, ["src/listed.ts"])).toEqual(expected);
      expect(() => measureTouchpoints(alias, "0".repeat(40), [])).toThrow("not in the Git store");
      NodeFS.unlinkSync(alias);

      run("jj", "git", "init", "--colocate");
      const workspace = NodePath.join(dir, "workspace");
      run("jj", "workspace", "add", workspace, "-r", upstream);
      NodeFS.rmSync(NodePath.join(workspace, ".git"), { recursive: true, force: true });
      NodeFS.writeFileSync(NodePath.join(workspace, "a.test.ts"), "one\n");
      expect(measureTouchpoints(workspace, upstream, ["src/listed.ts"])).toEqual(
        new Map([["a.test.ts", 1]]),
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists existing source files once and only upstream test files in the test baseline", () => {
    expect(new Set(manifest.files.map((entry) => entry.path)).size).toBe(manifest.files.length);
    expect(Number.isInteger(manifest.sourceRatchetSlack) && manifest.sourceRatchetSlack >= 0).toBe(
      true,
    );
    for (const entry of manifest.files) {
      expect(isUpstreamTestFile(entry.path), entry.path).toBe(false);
      expect(Number.isInteger(entry.maxChangedLines) && entry.maxChangedLines >= 0).toBe(true);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
      expect(NodeFS.existsSync(NodePath.join(root, entry.path)), entry.path).toBe(true);
    }
    for (const [file, ceiling] of Object.entries(testBaseline.files)) {
      expect(isUpstreamTestFile(file), file).toBe(true);
      expect(Number.isInteger(ceiling) && ceiling > 0, file).toBe(true);
    }
  });

  it("keeps upstream source hotspots and test files within their ratcheted ceilings", () => {
    const sha = upstreamTarget(root);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const measured = measureTouchpoints(
      root,
      sha,
      manifest.files.map((entry) => entry.path),
    );
    if (measured === null) return;
    const problems = [
      ...manifest.files.flatMap(
        (entry) =>
          evaluateSourceTouchpoint(
            entry,
            measured.get(entry.path) ?? 0,
            manifest.sourceRatchetSlack,
          ) ?? [],
      ),
      ...evaluateTestTouchpoints(testBaseline.files, measured),
    ];
    expect(problems).toEqual([]);
  });
});
