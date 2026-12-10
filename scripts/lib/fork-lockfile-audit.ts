const LOCKFILE = "pnpm-lock.yaml";
const WORKSPACE = "pnpm-workspace.yaml";
const DEPENDENCY_GROUPS = ["dependencies", "devDependencies", "optionalDependencies"];

type ReadFile = (ref: string, path: string) => string | null;

const YAML_KEY = /^(?:('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^:]+?)):(?:\s+(.*)|\s*)$/;
const YAML_FLOW_TOKEN = /'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^{}[\],'"]+|./g;

// pnpm emits block mappings (sometimes in multiple documents); workspace catalogs can also be inline.
// Only visit these sections: the lockfile's packages and snapshots carry unrelated YAML syntax.
function* yamlScalars(text: string, roots: ReadonlyArray<string>) {
  const parents: Array<{ indent: number; key: string }> = [];
  const scalar = (value: string) => {
    const token = /^(?:('(?:[^']|'')*')|("(?:[^"\\]|\\.)*")|([^\s].*?))(?:\s+#.*)?$/.exec(
      value.trim(),
    );
    if (!token) return "";
    if (token[1]) return token[1].slice(1, -1).replaceAll("''", "'");
    if (token[2]) return JSON.parse(token[2]) as string;
    return (token[3] ?? "").trimEnd();
  };
  function* values(path: string[], raw: string): Generator<{ path: string[]; value: string }> {
    if (!raw.startsWith("{")) {
      yield { path, value: scalar(raw) };
      return;
    }
    let depth = 0;
    let field = "";
    for (const [token] of raw.matchAll(YAML_FLOW_TOKEN)) {
      if (token === "{" || token === "[") depth++;
      if (token === "}" || token === "]") depth--;
      if (depth === 1 && token === "{") continue;
      if ((depth === 1 && token === ",") || depth === 0) {
        if (field.trim()) {
          const entry = YAML_KEY.exec(field.trim());
          if (!entry) throw new Error(`Invalid inline YAML mapping at ${path.join("/")}.`);
          yield* values([...path, scalar(entry[1]!)], entry[2]?.trim() ?? "");
        }
        field = "";
        if (depth === 0) return;
      } else field += token;
    }
    throw new Error(`Unclosed inline YAML mapping at ${path.join("/")}.`);
  }
  let active = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      active = roots.some((root) => line.startsWith(`${root}:`));
      parents.length = 0;
    }
    if (!active) continue;
    const entry = YAML_KEY.exec(line.trimStart());
    if (!entry) continue;
    while (parents.length && parents.at(-1)!.indent >= indent) parents.pop();
    const key = scalar(entry[1]!);
    const raw = entry[2]?.trim() ?? "";
    if (raw === "" || raw.startsWith("#")) parents.push({ indent, key });
    else yield* values([...parents.map((parent) => parent.key), key], raw);
  }
}

const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

type Version = { text: string; parts: [bigint, bigint, bigint]; pre: string[] };

function semver(text: string): Version | null {
  const match = VERSION.exec(text);
  if (!match) return null;
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((part) => /^0\d+$/.test(part))) return null;
  return { text, parts: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)], pre };
}

function resolvedVersion(raw: string): Version | null {
  return semver(raw.split("(", 1)[0]!);
}

function compare(left: Version, right: Version): number {
  for (const [index, part] of left.parts.entries()) {
    if (part !== right.parts[index]) return part < right.parts[index]! ? -1 : 1;
  }
  if (left.pre.length === 0 || right.pre.length === 0)
    return Math.sign(right.pre.length - left.pre.length);
  for (const [index, part] of left.pre.entries()) {
    const other = right.pre[index];
    if (other === undefined) return 1;
    if (part === other) continue;
    const numeric = /^\d+$/.test(part);
    const otherNumeric = /^\d+$/.test(other);
    if (numeric && otherNumeric) return BigInt(part) < BigInt(other) ? -1 : 1;
    if (numeric !== otherNumeric) return numeric ? -1 : 1;
    return part < other ? -1 : 1;
  }
  return left.pre.length - right.pre.length;
}

// Only grant an exemption for a demonstrably lower floor, not tags, protocols or opaque ranges.
function rangeFloor(range: string | undefined): Version | null {
  if (!range) return null;
  let floor: Version | null = null;
  for (const branch of range.trim().split(/\s*\|\|\s*/)) {
    let lower: Version | null = null;
    const parts = branch.replace(/([<>=~^]+)\s+/g, "$1").replace(/ - (\S+)$/, " <=$1");
    for (const token of parts.split(/\s+/)) {
      const match = /^(<=|>=|[<=>~^])?v?(.+)$/.exec(token);
      if (!match) return null;
      const [, operator, raw] = match;
      const partial = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*|[xX*]))?(?:\.[xX*])?$/.exec(raw!);
      const full = semver(raw!);
      const minor = partial?.[2] && /^\d+$/.test(partial[2]) ? partial[2] : undefined;
      const version = full ?? (partial && semver(`${partial[1]}.${minor ?? 0}.0`));
      if (!version) return null;
      if (operator?.startsWith("<")) continue;
      let bound = version;
      if (operator === ">") {
        const [major, minorPart, patch] = version.parts;
        if (version.pre.length > 0) {
          bound = semver(`${major}.${minorPart}.${patch}-${version.pre.join(".")}.0`)!;
        } else if (full) {
          bound = semver(`${major}.${minorPart}.${patch + 1n}`)!;
        } else {
          bound = semver(minor ? `${major}.${minorPart + 1n}.0` : `${major + 1n}.0.0`)!;
        }
      }
      if (lower === null || compare(bound, lower) > 0) lower = bound;
    }
    if (lower === null) return null;
    if (floor === null || compare(lower, floor) < 0) floor = lower;
  }
  return floor;
}

type Dependency = { section: string; location: string; group: string; name: string };

function key({ section, location, group, name }: Dependency): string {
  return JSON.stringify([section, location, group, name]);
}

function lockfile(text: string) {
  const entries = new Map<string, Dependency & { version: Version }>();
  for (const { path, value } of yamlScalars(text, ["catalogs", "importers"])) {
    const [section, location, third, fourth, fifth] = path;
    if (!location || !third) continue;
    const catalog = section === "catalogs" && fourth === "version" && path.length === 4;
    const importer =
      section === "importers" &&
      fifth === "version" &&
      path.length === 5 &&
      DEPENDENCY_GROUPS.includes(third);
    if (!catalog && !importer) continue;
    const version = resolvedVersion(value);
    if (!version) continue;
    const entry = {
      section,
      location,
      group: catalog ? "" : third,
      name: catalog ? third : fourth!,
      version,
    };
    entries.set(key(entry), entry);
  }
  return entries;
}

function manifests(readFile: ReadFile, ref: string) {
  const catalogs = new Map<string, string>();
  for (const { path, value } of yamlScalars(readFile(ref, WORKSPACE) ?? "", [
    "catalog",
    "catalogs",
  ])) {
    if (path[0] === "catalog" && path.length === 2)
      catalogs.set(JSON.stringify(["default", path[1]]), value);
    else if (path[0] === "catalogs" && path.length === 3)
      catalogs.set(JSON.stringify([path[1], path[2]]), value);
  }
  const importers = new Map<string, Record<string, Record<string, unknown>>>();
  return ({ section, location, group, name }: Dependency) => {
    const catalog = (label: string) => catalogs.get(JSON.stringify([label, name]));
    if (section === "catalogs") return catalog(location);
    let manifest = importers.get(location);
    if (!manifest) {
      const path = location === "." ? "package.json" : `${location}/package.json`;
      manifest = JSON.parse(readFile(ref, path) ?? "{}") as NonNullable<typeof manifest>;
      importers.set(location, manifest);
    }
    const declared = manifest[group]?.[name];
    if (typeof declared !== "string") return undefined;
    return declared.startsWith("catalog:") ? catalog(declared.slice(8) || "default") : declared;
  };
}

export interface LockfileDowngrade {
  readonly path: string;
  readonly name: string;
  readonly ours: string;
  readonly candidate: string;
  readonly theirs: string | null;
  readonly base: string | null;
}

export function auditLockfile(
  readFile: ReadFile,
  refs: {
    forkBase: string;
    candidate: string;
    upstreamTarget: string;
    upstreamBase: string | null;
  },
): LockfileDowngrade[] {
  const at = (ref: string | null) => lockfile(ref === null ? "" : (readFile(ref, LOCKFILE) ?? ""));
  const ours = at(refs.forkBase);
  const candidate = at(refs.candidate);
  const theirs = refs.candidate === refs.upstreamTarget ? candidate : at(refs.upstreamTarget);
  const base = at(refs.upstreamBase);
  const downgrades: LockfileDowngrade[] = [];
  const oursRange = manifests(readFile, refs.forkBase);
  const candidateRange = manifests(readFile, refs.candidate);
  for (const [id, entry] of candidate) {
    const prior = ours.get(id);
    if (!prior || compare(entry.version, prior.version) >= 0) continue;
    const before = rangeFloor(oursRange(prior));
    const after = rangeFloor(candidateRange(entry));
    if (before && after && compare(after, before) < 0 && compare(entry.version, after) >= 0)
      continue;
    downgrades.push({
      path: entry.group
        ? `importers/${entry.location}/${entry.group}`
        : `catalogs/${entry.location}`,
      name: entry.name,
      ours: prior.version.text,
      candidate: entry.version.text,
      theirs: theirs.get(id)?.version.text ?? null,
      base: base.get(id)?.version.text ?? null,
    });
  }
  return downgrades;
}
