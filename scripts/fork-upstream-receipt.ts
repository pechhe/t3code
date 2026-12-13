#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Thin git/CLI gate with no Effect runtime so it runs under plain node in the landing gate.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// The build copies this verifier alone, so its Node guard must stay self-contained.
export function requireRepositoryNode(repo: string, restart = false) {
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(repo, "package.json"), "utf8")) as {
    engines?: { node?: string };
  };
  const pin = manifest.engines?.node;
  if (typeof pin === "string" && /^\d+\.\d+\.\d+$/.test(pin) && process.versions.node !== pin) {
    const message = `These checks require Node ${pin}; running ${process.versions.node}. Run with vp env exec --node=${pin} node <command>.`;
    if (restart && process.env.T3_FORK_PINNED_NODE === undefined) {
      const child = NodeChildProcess.spawnSync(
        "vp",
        ["env", "exec", `--node=${pin}`, "node", ...process.argv.slice(1)],
        {
          stdio: "inherit",
          env: {
            ...process.env,
            PATH: (process.env.PATH ?? "")
              .split(NodePath.delimiter)
              .filter((entry) => !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(entry))
              .join(NodePath.delimiter),
            T3_FORK_PINNED_NODE: "1",
          },
        },
      );
      if (!child.error) {
        if (child.status !== 0) process.stderr.write(`${message}\n`);
        process.exit(child.status ?? 1);
      }
    }
    throw new Error(message);
  }
}

const RECEIPT_PATH = "fork/upstream-receipt.json";
const RECORD_PATH = "fork/differences.md";
const POLICY_PATH = "slipjay.json";
const SHA = /^[0-9a-f]{40}$/;
const DECISIONS = ["retain", "adopt", "adapt", "defer"];
const MAP_PATH = "fork/owners.tsv";
const RECEIPT_VERSION = 3;

export interface MergeInfo {
  readonly sha: string;
  readonly base: string;
  readonly target: string;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly merge: MergeInfo | null;
  readonly receipt: unknown;
}

// @effect-diagnostics-next-line extendsNativeError:off - This plain Node gate never puts GitError in an Effect failure channel.
class GitError extends Error {}

function git(repo: string, args: ReadonlyArray<string>, trim = true): string {
  try {
    const output = NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return trim ? output.trim() : output;
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr?.toString().trim();
    throw new GitError(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
  }
}

function gitOk(repo: string, args: ReadonlyArray<string>): boolean {
  try {
    git(repo, args);
    return true;
  } catch {
    return false;
  }
}

const short = (sha: string) => sha.slice(0, 12);

// The record's "Fork before merge" line names the fork commit the merge was made onto.
const FORK_BASELINE_LINE = /^(- Fork before merge: `)([0-9a-f]{40})(`)/m;

function newestMerge(repo: string, rev: string): MergeInfo | null {
  const sha = git(repo, ["rev-list", "--first-parent", "--merges", "-n1", rev]);
  return sha === "" ? null : mergeInfo(repo, sha);
}

function mergeInfo(repo: string, sha: string): MergeInfo {
  const [, base, target] = git(repo, ["rev-list", "--parents", "-n1", sha]).split(" ");
  if (base === undefined || target === undefined) throw new GitError(`${sha} is not a merge`);
  return { sha, base, target };
}

// Every entry of the record's `## Entries` section, in order. Read from the committed record
// so the entries demanded are the ones the reconciliation was written against.
export function recordHeadings(record: string): ReadonlyArray<string> {
  const lines = record.split("\n");
  const start = lines.findIndex((line) => line.trim() === "## Entries");
  if (start === -1) return [];
  return lines
    .slice(start + 1)
    .filter((line) => /^### \S/.test(line))
    .map((line) => line.slice(4).trim());
}

// Git reports renames as deletion + addition so neither side can lose its owner.
// NUL framing matters here (including leading whitespace in the first path).
function paths(repo: string, from: string, to: string) {
  return git(
    repo,
    ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, to, "--"],
    false,
  )
    .split("\0")
    .filter(Boolean);
}

// Only entire vendored snapshots have directory ownership. Every product,
// generated and removed path is listed literally.
function ownerPath(path: string) {
  return /^\.repos\/(?:alchemy-effect|effect|effect-smol)\//.exec(path)?.[0] ?? path;
}

function ownership(repo: string, rev: string, upstream: string) {
  const record = git(repo, ["show", rev + ":" + RECORD_PATH]);
  const headings = recordHeadings(record);
  const known = new Set(headings);
  if (!known.size || known.size !== headings.length)
    throw new GitError("missing or duplicate record entries at " + rev);
  const owners = new Map<string, string[]>();
  const raw = git(repo, ["show", rev + ":" + MAP_PATH], false);
  for (const row of raw.trimEnd().split("\n")) {
    const [path, names, ...extra] = row.split("\t");
    const keys = names?.split(",") ?? [];
    if (
      !path ||
      !keys.length ||
      new Set(keys).size !== keys.length ||
      extra.length ||
      owners.has(path) ||
      keys.some((key) => !known.has(key))
    ) {
      throw new GitError("invalid, duplicate or unknown ownership at " + rev + ": " + row);
    }
    owners.set(path, keys.sort());
  }
  const missing = paths(repo, upstream, rev).filter((path) => !owners.has(ownerPath(path)));
  if (missing.length)
    throw new GitError("unowned fork paths at " + rev + ": " + missing.join(", "));
  return { owners, record, headings };
}

function affectedEntries(repo: string, merge: MergeInfo, baseline: string, rev: string) {
  const before = ownership(repo, merge.base, baseline);
  const after = ownership(repo, rev, merge.target);
  const affected = new Set<string>();
  const touch = (path: string) => {
    for (const side of [before, after]) {
      for (const key of side.owners.get(ownerPath(path)) ?? []) affected.add(key);
    }
  };
  // A clean resolution to ours has no fork-side diff. Conversely, a
  // reconciliation may edit fork-only glue upstream never touched.
  for (const path of paths(repo, baseline, merge.target)) touch(path);
  for (const path of paths(repo, merge.base, rev)) touch(path);
  // Include the receipt itself even when generating its first draft.
  touch(RECEIPT_PATH);
  for (const path of new Set([...before.owners.keys(), ...after.owners.keys()])) {
    if (before.owners.get(path)?.join() !== after.owners.get(path)?.join()) touch(path);
  }
  const sections = (record: string) =>
    new Map(
      record
        .split(/^### /m)
        .slice(1)
        .map((body) => [body.split("\n")[0]?.trim(), body.trim()]),
    );
  const prior = sections(before.record);
  const current = sections(after.record);
  for (const key of [...before.headings, ...after.headings]) {
    if (prior.get(key) !== current.get(key)) affected.add(key);
  }
  return { before, after, required: [...affected].sort() };
}

function coverageProblems(options: {
  readonly required?: readonly string[];
  readonly record: string;
  // The record as the update found it: a disposition may still name an entry this
  // reconciliation retired, and an entry it retired must account for itself.
  readonly baselineRecord: string;
  readonly considered: ReadonlyArray<string>;
  readonly dispositions: ReadonlyArray<{ entry: string | null; decision: string }>;
}): ReadonlyArray<string> {
  const headings = recordHeadings(options.record);
  const baseline = recordHeadings(options.baselineRecord);
  const named = new Set(options.considered);
  const disposed = new Set(
    options.dispositions.map((d) => d.entry).filter((entry): entry is string => entry !== null),
  );
  const missing = (options.required ?? headings).filter((heading) => !named.has(heading));
  const unknown = [...new Set([...disposed, ...(options.required ? named : [])])].filter(
    (entry) => !headings.includes(entry) && !baseline.includes(entry),
  );
  const retired = baseline.filter(
    (heading) =>
      !headings.includes(heading) &&
      (options.required
        ? !options.dispositions.some(
            (d) => d.entry === heading && (d.decision === "adopt" || d.decision === "adapt"),
          )
        : !disposed.has(heading)),
  );
  const unexplained = options.required?.filter((key) => !disposed.has(key)) ?? [];
  return [
    ...(unexplained.length ? ["missing owner dispositions: " + unexplained.join(", ")] : []),
    ...(missing.length > 0
      ? [`coverage.entriesConsidered leaves out recorded entries: ${missing.join(", ")}`]
      : []),
    ...(unknown.length > 0
      ? [`dispositions name entries the record does not define: ${unknown.join(", ")}`]
      : []),
    ...(retired.length > 0
      ? [`record entries retired without a disposition: ${retired.join(", ")}`]
      : []),
  ];
}

function policyHash(policyJson: string): string {
  const parsed = JSON.parse(policyJson) as { requiredLandingVerification?: unknown };
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(parsed.requiredLandingVerification))
    .digest("hex");
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every(isString);

function validateSchema(receipt: unknown): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const bad = (path: string, expected: string) => problems.push(`${path}: expected ${expected}`);
  if (!isObject(receipt)) return ["receipt: expected object"];

  if (receipt.version !== 1 && receipt.version !== 2 && receipt.version !== RECEIPT_VERSION) {
    bad("version", `1 | 2 | ${RECEIPT_VERSION}`);
  }
  if (receipt.kind !== "update" && receipt.kind !== "seed") bad("kind", '"update" | "seed"');

  const ref = (value: unknown, path: string) => {
    if (!isObject(value)) return bad(path, "object");
    if (!isString(value.tag)) bad(`${path}.tag`, "string");
    if (!isString(value.sha) || !SHA.test(value.sha)) bad(`${path}.sha`, "40-hex sha");
  };
  const sha = (value: unknown, path: string) => {
    if (!isString(value) || !SHA.test(value)) bad(path, "40-hex sha");
  };

  if (!isObject(receipt.upstream)) bad("upstream", "object");
  else {
    ref(receipt.upstream.baseline, "upstream.baseline");
    ref(receipt.upstream.target, "upstream.target");
  }
  if (!isObject(receipt.fork)) bad("fork", "object");
  else sha(receipt.fork.base, "fork.base");
  if (!isObject(receipt.record)) bad("record", "object");
  else {
    if (receipt.record.path !== RECORD_PATH) bad("record.path", JSON.stringify(RECORD_PATH));
    sha(receipt.record.blob, "record.blob");
    if (receipt.version === 3) sha(receipt.record.ownersBlob, "record.ownersBlob");
  }
  if (!isObject(receipt.policy)) bad("policy", "object");
  else if (
    !isString(receipt.policy.requiredLandingVerificationSha256) ||
    !/^[0-9a-f]{64}$/.test(receipt.policy.requiredLandingVerificationSha256)
  ) {
    bad("policy.requiredLandingVerificationSha256", "64-hex sha256");
  }
  if (!isString(receipt.attempt) || receipt.attempt === "") bad("attempt", "non-empty string");
  if (!isString(receipt.reviewedAt) || Number.isNaN(Date.parse(receipt.reviewedAt))) {
    bad("reviewedAt", "ISO timestamp");
  }
  if (!isObject(receipt.reviewer)) bad("reviewer", "object");
  else {
    if (!isString(receipt.reviewer.thread)) bad("reviewer.thread", "string");
    if (!isString(receipt.reviewer.model)) bad("reviewer.model", "string");
  }

  const areas = isObject(receipt.coverage) ? receipt.coverage.areas : undefined;
  if (!isObject(receipt.coverage)) bad("coverage", "object");
  else {
    const coverage = receipt.coverage;
    if (!Number.isInteger(coverage.upstreamCommits) || (coverage.upstreamCommits as number) < 0) {
      bad("coverage.upstreamCommits", "non-negative integer");
    }
    if (!isStringArray(coverage.entriesConsidered)) bad("coverage.entriesConsidered", "string[]");
    if (!isStringArray(coverage.areas)) bad("coverage.areas", "string[]");
    if (
      !Array.isArray(coverage.exclusions) ||
      !coverage.exclusions.every((e) => isObject(e) && isString(e.what) && isString(e.why))
    ) {
      bad("coverage.exclusions", "{what, why}[]");
    }
  }

  if (!Array.isArray(receipt.dispositions)) bad("dispositions", "array");
  else {
    receipt.dispositions.forEach((d, i) => {
      const path = `dispositions[${i}]`;
      if (!isObject(d)) return bad(path, "object");
      if (d.entry !== null && !isString(d.entry)) bad(`${path}.entry`, "string | null");
      if (!isString(d.upstream) || d.upstream === "") bad(`${path}.upstream`, "non-empty string");
      if (!DECISIONS.includes(d.decision as string)) bad(`${path}.decision`, DECISIONS.join(" | "));
      if (!isStringArray(d.requirements)) bad(`${path}.requirements`, "string[]");
      if (!isStringArray(d.evidence)) bad(`${path}.evidence`, "string[]");
      if (receipt.version === 3 && d.entry !== null) {
        for (const name of ["requirements", "evidence"]) {
          const values = d[name];
          if (!isStringArray(values) || !values.some((v) => v.trim()))
            bad(path + "." + name, "non-empty explanation");
        }
        if (!isString(d.upstream) || !d.upstream.trim())
          bad(path + ".upstream", "non-empty explanation");
      }
      if (d.decision === "defer" && (!isString(d.reassessWhen) || d.reassessWhen === "")) {
        bad(`${path}.reassessWhen`, "non-empty string when decision is defer");
      }
    });
    if (
      receipt.dispositions.length === 0 &&
      !(isStringArray(areas) && areas.some((a) => a.trim() !== ""))
    ) {
      problems.push("dispositions: empty requires non-empty coverage.areas");
    }
  }

  if (
    !Array.isArray(receipt.unresolved) ||
    !receipt.unresolved.every(
      (u) =>
        isObject(u) &&
        (u.kind === "evidence" || u.kind === "owner-decision") &&
        isString(u.summary) &&
        isString(u.resumeBy),
    )
  ) {
    bad("unresolved", "{kind: evidence | owner-decision, summary, resumeBy}[]");
  }
  if (
    !Array.isArray(receipt.checks) ||
    !receipt.checks.every(
      (c) =>
        isObject(c) &&
        isString(c.command) &&
        ["passed", "failed", "not-run"].includes(c.result as string) &&
        isString(c.note),
    )
  ) {
    bad("checks", "{command, result: passed | failed | not-run, note}[]");
  }
  if (receipt.result !== "reconciled" && receipt.result !== "blocked") {
    bad("result", '"reconciled" | "blocked"');
  }
  return problems;
}

export function verify(options: {
  readonly repo: string;
  readonly rev: string;
  readonly landed?: string | undefined;
}): VerifyResult {
  const { repo, rev, landed } = options;
  const fail = (
    reasons: ReadonlyArray<string>,
    merge: MergeInfo | null,
    receipt: unknown = null,
  ): VerifyResult => ({ ok: false, reasons, merge, receipt });

  const merge = newestMerge(repo, rev);
  if (merge === null) return fail(["no upstream merge found"], null);

  let raw: string;
  try {
    raw = git(repo, ["show", `${rev}:${RECEIPT_PATH}`]);
  } catch {
    return fail(
      [`missing receipt for merge of ${merge.target} (${RECEIPT_PATH} at ${rev})`],
      merge,
    );
  }
  let receipt: unknown;
  try {
    receipt = JSON.parse(raw);
  } catch (error) {
    return fail([`invalid JSON in ${RECEIPT_PATH}: ${(error as Error).message}`], merge);
  }
  const problems = validateSchema(receipt);
  if (problems.length > 0) {
    return fail([`invalid receipt: ${problems.join("; ")}`], merge, receipt);
  }
  const r = receipt as {
    version: number;
    upstream: { baseline: { sha: string }; target: { sha: string } };
    fork: { base: string };
    record: { blob: string; ownersBlob?: string };
    policy: { requiredLandingVerificationSha256: string };
    coverage: { entriesConsidered: ReadonlyArray<string> };
    dispositions: ReadonlyArray<{ entry: string | null; decision: string }>;
    unresolved: ReadonlyArray<{ kind: string; summary: string }>;
    result: string;
  };

  if (r.upstream.target.sha !== merge.target || r.fork.base !== merge.base) {
    return fail(
      [
        `stale receipt: reviewed ${r.upstream.target.sha} onto ${r.fork.base}, candidate merges ${merge.target} onto ${merge.base}`,
      ],
      merge,
      receipt,
    );
  }

  const reasons: Array<string> = [];
  if (r.upstream.baseline.sha === r.upstream.target.sha) {
    reasons.push("baseline must differ from target");
  } else if (!gitOk(repo, ["merge-base", "--is-ancestor", r.upstream.baseline.sha, merge.base])) {
    reasons.push(
      `baseline ${r.upstream.baseline.sha} is not an ancestor of fork base ${merge.base}`,
    );
  }

  const changedIn = git(repo, ["log", "-1", "--format=%H", rev, "--", RECEIPT_PATH]);
  // A merge this candidate introduces is reviewed as the candidate stands: nothing may
  // follow the reconciliation. A merge that already landed keeps its receipt while
  // ordinary fork work, each change gated on its own, lands after it.
  const introduced =
    landed !== undefined && !gitOk(repo, ["merge-base", "--is-ancestor", merge.sha, landed]);
  // Ordinary landings must cover today's tree, not rewrite the last receipt.
  if (
    landed !== undefined ||
    r.version === 3 ||
    gitOk(repo, ["cat-file", "-e", rev + ":" + MAP_PATH])
  ) {
    try {
      ownership(repo, rev, merge.target);
    } catch (error) {
      reasons.push((error as Error).message);
    }
  }
  if (
    (introduced || gitOk(repo, ["cat-file", "-e", merge.base + ":" + MAP_PATH])) &&
    r.version !== 3
  )
    reasons.push("new upstream merges require receipt version 3");
  if (changedIn === "" || !gitOk(repo, ["merge-base", "--is-ancestor", merge.sha, changedIn])) {
    reasons.push(`receipt was not committed at or after merge ${merge.sha}`);
  } else if (introduced && changedIn !== git(repo, ["rev-parse", rev])) {
    reasons.push(
      `stale receipt: candidate changes follow the reconciliation (${short(changedIn)}); update the receipt in the candidate's last commit`,
    );
  } else {
    try {
      const blob = git(repo, ["rev-parse", `${changedIn}:${RECORD_PATH}`]);
      if (blob !== r.record.blob) {
        reasons.push(`record blob mismatch: receipt read ${r.record.blob}, committed ${blob}`);
      }
    } catch {
      reasons.push(`${RECORD_PATH} missing at ${short(changedIn)}`);
    }
    try {
      const named = FORK_BASELINE_LINE.exec(
        git(repo, ["show", `${changedIn}:${RECORD_PATH}`]),
      )?.[2];
      if (named !== undefined && named !== r.fork.base) {
        reasons.push(
          `record baseline names fork commit ${named}, receipt fork.base is ${r.fork.base}`,
        );
      }
    } catch {
      // A missing record is already reported above.
    }
    // A receipt a candidate introduces is judged as the candidate stands, whatever version it
    // claims; only a landed update reading an older receipt keeps that receipt's own meaning.
    if (r.version === RECEIPT_VERSION) {
      try {
        const previous = newestMerge(repo, merge.base);
        if (!previous || previous.target !== r.upstream.baseline.sha)
          reasons.push("wrong previous upstream baseline");
        else {
          if (git(repo, ["rev-parse", changedIn + ":" + MAP_PATH]) !== r.record.ownersBlob)
            reasons.push("ownership blob mismatch");
          const { before, after, required } = affectedEntries(
            repo,
            merge,
            previous.target,
            changedIn,
          );
          reasons.push(
            ...coverageProblems({
              record: after.record,
              baselineRecord: before.record,
              required,
              considered: r.coverage.entriesConsidered,
              dispositions: r.dispositions,
            }),
          );
        }
      } catch (error) {
        reasons.push((error as Error).message);
      }
    } else if (r.version === 2 || introduced) {
      try {
        const record = git(repo, ["show", `${changedIn}:${RECORD_PATH}`]);
        let baselineRecord = "";
        try {
          baselineRecord = git(repo, ["show", `${r.fork.base}:${RECORD_PATH}`]);
        } catch {
          // A fork base without the record still leaves the receipt's own coverage to judge.
        }
        reasons.push(
          ...coverageProblems({
            record,
            baselineRecord,
            considered: r.coverage.entriesConsidered,
            dispositions: r.dispositions,
          }),
        );
      } catch {
        // A missing record is already reported above.
      }
    }
    try {
      const actual = policyHash(git(repo, ["show", `${changedIn}:${POLICY_PATH}`]));
      if (actual !== r.policy.requiredLandingVerificationSha256) {
        reasons.push(
          `policy hash mismatch: receipt ${r.policy.requiredLandingVerificationSha256}, committed ${actual}`,
        );
      }
    } catch (error) {
      reasons.push(
        `cannot hash ${POLICY_PATH} at ${short(changedIn)}: ${(error as Error).message}`,
      );
    }
  }

  const ownerDecisions = r.unresolved.filter((u) => u.kind === "owner-decision");
  if (r.result !== "reconciled" || ownerDecisions.length > 0) {
    const summaries = (r.result === "reconciled" ? ownerDecisions : r.unresolved).map(
      (u) => u.summary,
    );
    reasons.push(
      `reconciliation blocked: ${summaries.length > 0 ? summaries.join("; ") : `result is ${r.result}`}`,
    );
  }

  return reasons.length > 0
    ? fail(reasons, merge, receipt)
    : { ok: true, reasons: [], merge, receipt };
}

export function skeleton(options: {
  readonly repo: string;
  readonly rev: string;
  readonly tag: string;
  readonly baselineTag?: string | undefined;
}) {
  const { repo, rev } = options;
  const merge = newestMerge(repo, rev);
  if (merge === null) throw new GitError("no upstream merge found");
  const previous = git(repo, ["rev-list", "--first-parent", "--merges", "-n1", merge.base]);
  if (previous === "") throw new GitError("no earlier upstream merge to take a baseline from");
  const baselineSha = mergeInfo(repo, previous).target;
  let baselineTag = options.baselineTag;
  if (baselineTag === undefined) {
    try {
      baselineTag = git(repo, ["describe", "--tags", "--exact-match", baselineSha]);
    } catch {
      baselineTag = "";
    }
  }
  return {
    version: RECEIPT_VERSION,
    kind: "update",
    upstream: {
      baseline: { tag: baselineTag, sha: baselineSha },
      target: { tag: options.tag, sha: merge.target },
    },
    fork: { base: merge.base },
    record: {
      ownersBlob: git(repo, ["rev-parse", rev + ":" + MAP_PATH]),
      path: RECORD_PATH,
      blob: git(repo, ["rev-parse", `${rev}:${RECORD_PATH}`]),
    },
    policy: {
      requiredLandingVerificationSha256: policyHash(git(repo, ["show", `${rev}:${POLICY_PATH}`])),
    },
    attempt: "",
    reviewedAt: "",
    reviewer: { thread: "", model: "" },
    coverage: {
      upstreamCommits: Number(
        git(repo, ["rev-list", "--count", `${baselineSha}..${merge.target}`]),
      ),
      entriesConsidered: affectedEntries(repo, merge, baselineSha, rev).required,
      areas: [],
      exclusions: [],
    },
    dispositions: [],
    unresolved: [],
    checks: [],
    result: "blocked",
  };
}

// After rebasing the merge onto a newer fork base, bring the receipt and the record's
// baseline line to it and re-pin the record blob, in the working tree.
export function rebaseReceipt(options: { readonly repo: string; readonly fork: string }): string {
  const { repo } = options;
  const fork = git(repo, ["rev-parse", "--verify", `${options.fork}^{commit}`]);
  const receiptFile = NodePath.join(repo, RECEIPT_PATH);
  const recordFile = NodePath.join(repo, RECORD_PATH);
  const record = NodeFS.readFileSync(recordFile, "utf8");
  if (!FORK_BASELINE_LINE.test(record))
    throw new Error(`${RECORD_PATH} has no "Fork before merge" line`);
  NodeFS.writeFileSync(recordFile, record.replace(FORK_BASELINE_LINE, `$1${fork}$3`));
  const blob = git(repo, ["hash-object", RECORD_PATH]);
  const receipt = NodeFS.readFileSync(receiptFile, "utf8");
  const next = receipt
    .replace(/("fork":\s*\{\s*"base":\s*")[0-9a-f]{40}(")/, `$1${fork}$2`)
    .replace(/("blob":\s*")[0-9a-f]{40}(")/, `$1${blob}$2`);
  if (!next.includes(fork) || !next.includes(blob))
    throw new Error(`cannot update ${RECEIPT_PATH}`);
  NodeFS.writeFileSync(receiptFile, next);
  return fork;
}

// In a colocated jj checkout (SlipJay's runner and workspaces) git's HEAD is the parent
// of the working-copy commit, so the candidate is jj's `@`, or its parent when `@` is
// an empty, undescribed commit started on top of it.
function currentRevision(repo: string): string {
  const jj = (revset: string) =>
    NodeChildProcess.execFileSync(
      "jj",
      ["--ignore-working-copy", "log", "-r", revset, "--no-graph", "-T", 'commit_id ++ "\\n"'],
      { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  try {
    return jj('@ ~ (empty() & description(exact:""))') || jj("@-");
  } catch {
    return "HEAD";
  }
}

// The landing gate reads this CLI's stdout text, stderr text and exit code, so it writes
// those streams itself: Effect logging would add a runtime and reformat what it reports.
const writeLine = (line: string) => process.stdout.write(`${line}\n`);
const writeError = (line: string) => process.stderr.write(`${line}\n`);

function main(argv: ReadonlyArray<string>): number {
  const [command, ...rest] = argv;
  try {
    const { values } = NodeUtil.parseArgs({
      args: rest,
      options: {
        rev: { type: "string" },
        landed: { type: "string" },
        repo: { type: "string", default: process.cwd() },
        json: { type: "boolean", default: false },
        tag: { type: "string" },
        fork: { type: "string" },
        "baseline-tag": { type: "string" },
      },
      strict: true,
    });
    const scriptRoot = NodePath.resolve(import.meta.dirname, "..");
    requireRepositoryNode(
      NodeFS.existsSync(NodePath.join(scriptRoot, "package.json")) ? scriptRoot : values.repo,
      true,
    );
    if (command === "verify") {
      if (
        values.landed !== undefined &&
        !gitOk(values.repo, ["rev-parse", "--verify", values.landed])
      ) {
        throw new Error(`cannot resolve --landed ${values.landed}`);
      }
      const result = verify({
        repo: values.repo,
        rev: values.rev ?? currentRevision(values.repo),
        landed: values.landed,
      });
      if (values.json) {
        writeLine(JSON.stringify(result, null, 2));
      } else if (result.ok && result.merge !== null) {
        const target = (result.receipt as { upstream: { target: { tag: string } } }).upstream.target
          .tag;
        writeLine(
          `receipt ok: ${target} (${short(result.merge.target)}) onto ${short(result.merge.base)}`,
        );
      } else {
        for (const reason of result.reasons) writeError(reason);
      }
      return result.ok ? 0 : 1;
    }
    if (command === "skeleton") {
      if (values.tag === undefined) throw new Error("skeleton requires --tag <tag>");
      const rev = values.rev ?? currentRevision(values.repo);
      writeLine(
        JSON.stringify(
          skeleton({
            repo: values.repo,
            rev,
            tag: values.tag,
            baselineTag: values["baseline-tag"],
          }),
          null,
          2,
        ),
      );
      return 0;
    }
    if (command === "rebase") {
      if (values.fork === undefined) throw new Error("rebase requires --fork <fork base commit>");
      const fork = rebaseReceipt({ repo: values.repo, fork: values.fork });
      writeLine(`receipt and record now name fork base ${short(fork)}; run verify`);
      return 0;
    }
    throw new Error("usage: fork-upstream-receipt.ts verify|skeleton|rebase [options]");
  } catch (error) {
    writeError((error as Error).message);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
