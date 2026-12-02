import { assert, it } from "@effect/vitest";

import { buildRuntimeInstructions, listsPullRequestLinking } from "./runtimeInstructions.ts";

it.each([
  { nonGit: true, delegated: false, expected: false },
  { nonGit: false, delegated: false, expected: true },
  { nonGit: undefined, delegated: false, expected: true },
])(
  "drops PR instructions only for a definitively non-git directory: %j",
  ({ expected, ...context }) => {
    const instructions = buildRuntimeInstructions({
      harness: "Codex",
      pullRequestLinking: listsPullRequestLinking(context),
    });
    assert.equal(instructions.includes("<pull_request_linking>"), expected);
  },
);
