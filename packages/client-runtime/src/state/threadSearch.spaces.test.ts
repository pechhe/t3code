import {
  EnvironmentId,
  ProjectId,
  type OrchestrationV2SearchThreadsInput,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createThreadSearchResultsAtomFamily, makeThreadSearchKey } from "./threadSearch.ts";

// Fork: sidebar-separate-spaces. A space's search sends its project ids, so the server scopes
// message hits before its cap whether or not the environment omits older settled threads.
const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

it("sends the space's project ids with and without an older settled cutoff", () => {
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    olderSettledBefore: (environmentId) =>
      Atom.make(environmentId === envA ? "2026-10-01T00:00:00.000Z" : null),
    labelPrefix: "test:thread-search-spaces",
  });
  const registry = AtomRegistry.make();
  const projectIds = [ProjectId.make("project-home")];

  try {
    registry.get(search.results(makeThreadSearchKey([envA, envB], "needle", {
          projectIdsByEnvironment: { [envA]: projectIds, [envB]: projectIds },
        })));
    expect(inputs).toEqual([
      [envA, { query: "needle", projectIds, olderSettledBefore: "2026-10-01T00:00:00.000Z" }],
      [envB, { query: "needle", projectIds }],
    ]);
  } finally {
    registry.dispose();
  }
});
