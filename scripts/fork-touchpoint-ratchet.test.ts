// @effect-diagnostics nodeBuiltinImport:off - Compares working-tree hotspot files against upstream.target.sha in Git and JJ workspaces.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

interface TouchpointEntry {
  readonly path: string;
  readonly kind: "source" | "test";
  readonly maxChangedLines: number;
  readonly reason: string;
}

interface TouchpointManifest {
  readonly description: string;
  readonly sourceRatchetSlack: number;
  readonly testRatchetSlack: number;
  readonly files: ReadonlyArray<TouchpointEntry>;
}

const root = NodePath.resolve(import.meta.dirname, "..");
const manifest = JSON.parse(
  NodeFS.readFileSync(new URL("../fork/upstream-touchpoints.json", import.meta.url), "utf8"),
) as TouchpointManifest;
const receipt = JSON.parse(
  NodeFS.readFileSync(new URL("../fork/upstream-receipt.json", import.meta.url), "utf8"),
) as { readonly upstream: { readonly target: { readonly sha: string } } };

function evaluateTouchpointBudget(
  entry: TouchpointEntry,
  changedLines: number,
  slacks: { readonly source: number; readonly test: number },
): string | null {
  if (changedLines > entry.maxChangedLines) {
    const advice =
      entry.kind === "test"
        ? "Put new fork test cases in a sibling *.fork.test.ts file instead of expanding this upstream test file."
        : "Keep new fork logic in a fork-owned module with only a thin hook here, or update fork/upstream-touchpoints.json if an upstream merge or unavoidable hook raised the baseline.";
    return `${entry.path}: ${changedLines} changed lines vs upstream exceeds maxChangedLines=${entry.maxChangedLines} (+${changedLines - entry.maxChangedLines}). ${advice}`;
  }
  const slack = entry.kind === "test" ? slacks.test : slacks.source;
  if (changedLines < entry.maxChangedLines - slack) {
    return `${entry.path}: ${changedLines} changed lines is below maxChangedLines=${entry.maxChangedLines} (slack ${slack}); tighten maxChangedLines to ${changedLines} in fork/upstream-touchpoints.json.`;
  }
  return null;
}

function readUpstreamFile(upstreamSha: string, relPath: string): string | "shallow-missing" {
  const gitShow = NodeChildProcess.spawnSync(
    "git",
    ["-C", root, "show", `${upstreamSha}:${relPath}`],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (gitShow.status === 0) return gitShow.stdout;

  // SlipJay's JJ workspaces may have no .git directory; read directly via jj without snapshotting.
  const jjShow = NodeChildProcess.spawnSync(
    "jj",
    ["-R", root, "--ignore-working-copy", "file", "show", "-r", upstreamSha, `root:"${relPath}"`],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (jjShow.status === 0) return jjShow.stdout;

  const shallow = NodeChildProcess.spawnSync(
    "git",
    ["-C", root, "rev-parse", "--is-shallow-repository"],
    { encoding: "utf8" },
  );
  if (shallow.status === 0 && shallow.stdout.trim() === "true") {
    return "shallow-missing";
  }

  throw new Error(
    `Could not read ${upstreamSha}:${relPath} via git or jj:\ngit: ${gitShow.stderr}\njj: ${jjShow.stderr}`,
  );
}

function countChangedLines(upstreamContent: string, currentPath: string, tmpDir: string): number {
  const tmpUpstream = NodePath.join(tmpDir, NodePath.basename(currentPath));
  NodeFS.writeFileSync(tmpUpstream, upstreamContent, "utf8");
  const diff = NodeChildProcess.spawnSync(
    "git",
    ["diff", "--no-index", "--numstat", "--", tmpUpstream, currentPath],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  expect(diff.error).toBeUndefined();
  expect([0, 1], diff.stderr).toContain(diff.status);
  const firstLine = diff.stdout.trim().split("\n")[0];
  if (!firstLine) return 0;
  const [addedStr, deletedStr] = firstLine.split("\t");
  const added = Number(addedStr);
  const deleted = Number(deletedStr);
  if (!Number.isFinite(added) || !Number.isFinite(deleted)) {
    throw new Error(`Unexpected git diff --numstat line for ${currentPath}: ${firstLine}`);
  }
  return added + deleted;
}

describe("fork upstream-touchpoint ratchet", () => {
  it("enforces upper bounds and downward tightening on unit cases", () => {
    const slacks = { source: 25, test: 0 };
    const sourceEntry: TouchpointEntry = {
      path: "apps/server/src/ws.ts",
      kind: "source",
      maxChangedLines: 100,
      reason: "Core upstream router",
    };
    const testEntry: TouchpointEntry = {
      path: "apps/server/src/example.test.ts",
      kind: "test",
      maxChangedLines: 100,
      reason: "Upstream test file",
    };

    expect(evaluateTouchpointBudget(sourceEntry, 100, slacks)).toBeNull();
    expect(evaluateTouchpointBudget(sourceEntry, 75, slacks)).toBeNull();
    expect(evaluateTouchpointBudget(sourceEntry, 101, slacks)).toContain(
      "exceeds maxChangedLines=100",
    );
    expect(evaluateTouchpointBudget(sourceEntry, 74, slacks)).toContain(
      "tighten maxChangedLines to 74",
    );

    expect(evaluateTouchpointBudget(testEntry, 100, slacks)).toBeNull();
    expect(evaluateTouchpointBudget(testEntry, 101, slacks)).toContain("sibling *.fork.test.ts");
    expect(evaluateTouchpointBudget(testEntry, 99, slacks)).toContain(
      "tighten maxChangedLines to 99",
    );
  });

  it("validates fork/upstream-touchpoints.json structure without duplicates", () => {
    expect(manifest.files.length).toBeGreaterThan(0);
    expect(new Set(manifest.files.map((entry) => entry.path)).size).toBe(manifest.files.length);
    expect(Number.isInteger(manifest.sourceRatchetSlack) && manifest.sourceRatchetSlack >= 0).toBe(
      true,
    );
    expect(Number.isInteger(manifest.testRatchetSlack) && manifest.testRatchetSlack >= 0).toBe(
      true,
    );
    for (const entry of manifest.files) {
      expect(["source", "test"]).toContain(entry.kind);
      expect(Number.isInteger(entry.maxChangedLines) && entry.maxChangedLines >= 0).toBe(true);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
      expect(NodeFS.existsSync(NodePath.join(root, entry.path)), entry.path).toBe(true);
    }
  });

  it("keeps guarded upstream hotspots within their ratcheted diff ceilings", () => {
    const upstreamSha = receipt.upstream.target.sha;
    expect(upstreamSha).toMatch(/^[0-9a-f]{40}$/);

    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-touchpoints-"));
    const problems: Array<string> = [];
    try {
      for (const entry of manifest.files) {
        const upstreamContent = readUpstreamFile(upstreamSha, entry.path);
        if (upstreamContent === "shallow-missing") return;
        const changedLines = countChangedLines(
          upstreamContent,
          NodePath.join(root, entry.path),
          tmpDir,
        );
        const problem = evaluateTouchpointBudget(entry, changedLines, {
          source: manifest.sourceRatchetSlack,
          test: manifest.testRatchetSlack,
        });
        if (problem !== null) problems.push(problem);
      }
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(problems).toEqual([]);
  });
});
