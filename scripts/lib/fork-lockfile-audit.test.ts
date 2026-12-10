import { expect, it } from "vite-plus/test";
import { auditLockfile } from "./fork-lockfile-audit.ts";

const refs = {
  forkBase: "fork",
  candidate: "merge",
  upstreamTarget: "upstream",
  upstreamBase: "base",
};

function audit(files: Record<string, string>) {
  return auditLockfile((ref, path) => files[`${ref}:${path}`] ?? null, refs);
}

it.each([
  ["3.56.0(react@19.2.0)(dep@1.0.0(other@2.0.0))", "3.44.0(react@19.2.0)", "3.56.0", "3.44.0"],
  ["2.10.0", "2.9.0", "2.10.0", "2.9.0"],
  ["2.0.0-rc.12", "2.0.0-rc.9", "2.0.0-rc.12", "2.0.0-rc.9"],
  ["2.0.0", "2.0.0-rc.1", "2.0.0", "2.0.0-rc.1"],
  ["2.0.0(react@18.0.0)", "2.0.0(react@19.0.0)", null, null],
  ["2.0.0+build.1", "2.0.0+build.0", null, null],
  ["2.0.0-rc.1", "2.0.0", null, null],
  ["2.0.0", "link:../1.0.0", null, null],
  ["2.0.0", "workspace:1.0.0", null, null],
  ["2.0.0", "file:../1.0.0.tgz", null, null],
  ["2.0.0", "npm:replacement@1.0.0", null, null],
])("compares resolved versions %s and %s", (ours, candidate, oldVersion, newVersion) => {
  const lock = (version: string) => `importers:
  .:
    dependencies:
      example:
        version: '${version}'
`;
  expect(
    audit({ "fork:pnpm-lock.yaml": lock(ours!), "merge:pnpm-lock.yaml": lock(candidate!) }),
  ).toEqual(
    oldVersion === null
      ? []
      : [
          {
            path: "importers/./dependencies",
            name: "example",
            ours: oldVersion,
            candidate: newVersion,
            theirs: null,
            base: null,
          },
        ],
  );
});

it("reports default and named catalogs and each importer dependency group across lockfile documents", () => {
  const lock = (version: string) => `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        version: ${version}
packages:
  ignored:
    version: ${version}
---
lockfileVersion: '9.0'
catalogs:
  default:
    pele:
      specifier: ^1.0.0
      version: ${version} # generated
  'test':
    '@scope/test':
      version: "${version}"
importers:
  'apps/web':
    dependencies:
      pele:
        specifier: 'catalog:'
        version: ${version}
    devDependencies:
      '@scope/test':
        version: ${version}
    optionalDependencies:
      extra:
        version: '${version}(other@1.0.0)'
snapshots:
  another:
    version: ${version}
`;
  const results = audit({
    "fork:pnpm-lock.yaml": lock("1.9.0"),
    "merge:pnpm-lock.yaml": lock("1.5.0"),
    "upstream:pnpm-lock.yaml": lock("1.3.0"),
    "base:pnpm-lock.yaml": lock("1.1.0"),
  });
  expect(results).toEqual(
    [
      ["catalogs/default", "pele"],
      ["catalogs/test", "@scope/test"],
      ["importers/apps/web/dependencies", "pele"],
      ["importers/apps/web/devDependencies", "@scope/test"],
      ["importers/apps/web/optionalDependencies", "extra"],
    ].map(([path, name]) => ({
      path,
      name,
      ours: "1.9.0",
      candidate: "1.5.0",
      theirs: "1.3.0",
      base: "1.1.0",
    })),
  );
});

it("only exempts lowered manifest floors, including an importer following a named catalog", () => {
  const lock = (version: string) => `catalogs:
  default:
    deliberate:
      version: ${version}
  named:
    shared:
      version: ${version}
importers:
  .:
    dependencies:
      deliberate:
        version: ${version}
      changedWithoutLowerFloor:
        version: ${version}
      unchanged:
        version: ${version}
      outsideLowerRange:
        version: ${version}
      shared:
        version: ${version}
`;
  const workspace = (range: string) => `catalog:
  deliberate: '${range}'
catalogs: { named: { shared: '${range}' } } # direct catalog consumers follow this change
`;
  const manifest = (
    deliberate: string,
    changedWithoutLowerFloor: string,
    outsideLowerRange: string,
  ) =>
    JSON.stringify({
      dependencies: {
        deliberate,
        changedWithoutLowerFloor,
        unchanged: "^1.0.0",
        outsideLowerRange,
        shared: "catalog:named",
      },
    });
  expect(
    audit({
      "fork:pnpm-lock.yaml": lock("2.2.0"),
      "merge:pnpm-lock.yaml": lock("1.5.0"),
      "fork:pnpm-workspace.yaml": workspace("^2.0.0"),
      "merge:pnpm-workspace.yaml": workspace("~1.5.0"),
      "fork:package.json": manifest(">=2.0.0 <3.0.0", "^1.0.0", "^2.0.0"),
      "merge:package.json": manifest(">1.2 <2.0.0", "~1.0.0", ">1.5.0"),
    }),
  ).toEqual(
    ["changedWithoutLowerFloor", "unchanged", "outsideLowerRange"].map((name) => ({
      path: "importers/./dependencies",
      name,
      ours: "2.2.0",
      candidate: "1.5.0",
      theirs: null,
      base: null,
    })),
  );
});
