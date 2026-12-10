import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  type AgentPolicyManifest as AgentPolicyManifestType,
  AgentPolicyManifest,
  AgentPolicyManifestEdit,
  AgentPolicySnapshot,
  AgentTaskRequest,
  AgentTaskBinding,
  AgentTaskWireRequest,
  StoredAgentRole,
  agentTaskTopic,
  grantsBrowserTasks,
  hidesTool,
  modelMaker,
} from "./agentPolicy.ts";
import { DEFAULT_DELEGATION_STANCE, DelegationStanceChoice } from "./delegationStance.ts";

const decodeManifest = Schema.decodeUnknownSync(AgentPolicyManifest);
// Policies are only ever written in the current form, with `implementer`.
const encodeAnyManifest = Schema.encodeSync(AgentPolicyManifest);
const encodeManifest = (manifest: AgentPolicyManifestType) =>
  encodeAnyManifest(manifest) as Extract<
    typeof AgentPolicyManifest.Encoded,
    { readonly roles: { readonly implementer: unknown } }
  >;
const decodeManifestExit = Schema.decodeUnknownExit(AgentPolicyManifest);
const decodeSnapshot = Schema.decodeUnknownSync(AgentPolicySnapshot);
const decodeBinding = Schema.decodeUnknownSync(AgentTaskBinding);
const encodeBinding = Schema.encodeSync(AgentTaskBinding);
const encodeRequest = Schema.encodeSync(AgentTaskRequest);
const decodeRequest = Schema.decodeUnknownSync(AgentTaskRequest);
const decodeStoredRole = Schema.decodeSync(StoredAgentRole);
const decodeStanceChoice = Schema.decodeSync(DelegationStanceChoice);
const encodeStanceChoice = Schema.encodeSync(DelegationStanceChoice);

const role = (pool: string, effort: Record<string, object>, extra: object = {}) => ({
  pool,
  sourceAccess: "read-only",
  toolProfile: "source-reader",
  taskClasses: ["non-ui"],
  restrictions: {},
  effort,
  ...extra,
});
const legacy = {
  version: 1,
  revision: "2026-10-15.2",
  models: {
    haiku: { driverKind: "claudeAgent", model: "claude-haiku", effortOption: "effort" },
    luna: { driverKind: "codex", model: "gpt-luna", effortOption: "reasoningEffort" },
    sol: { driverKind: "codex", model: "gpt-sol", effortOption: "reasoningEffort" },
    sonnet: { driverKind: "claudeAgent", model: "claude-sonnet", effortOption: "effort" },
    opus: { driverKind: "claudeAgent", model: "claude-opus", effortOption: "effort" },
  },
  pools: {
    fast: { allow: ["haiku", "luna"], prefer: ["haiku", "luna"] },
    workhorse: { allow: ["sol", "sonnet"], prefer: ["sol", "sonnet"] },
    ui: { allow: ["opus"], prefer: ["opus"] },
    advisor: { allow: ["opus", "sonnet"], prefer: ["opus"] },
  },
  roles: {
    "chore-worker": {
      ...role("fast", { haiku: { default: "high" }, luna: { default: "high" } }),
      brief: "roles/chore-worker.md",
      sourceAccess: "scoped-write",
      toolProfile: "implementation",
    },
    "implementation-worker": {
      ...role("workhorse", {
        sol: { default: "medium", demanding: "high" },
        sonnet: { default: "medium", demanding: "high" },
      }),
      brief: "roles/implementation-worker.md",
      sourceAccess: "scoped-write",
      toolProfile: "implementation",
    },
    "ui-worker": {
      ...role("ui", { opus: { default: "high" } }),
      brief: "roles/ui-worker.md",
      sourceAccess: "scoped-write",
      toolProfile: "implementation",
      taskClasses: ["ui", "mixed"],
    },
    browser: {
      ...role("fast", { haiku: { default: "medium" } }, { restrictions: { "non-ui": ["haiku"] } }),
      brief: "roles/browser.md",
      toolProfile: "phi",
    },
    "ui-verifier": {
      ...role("fast", { haiku: { default: "low" } }),
      brief: "roles/ui-verifier.md",
      toolProfile: "phi",
    },
    advisor: {
      ...role("advisor", { opus: { default: "high" }, sonnet: { default: "high" } }),
      brief: "roles/advisor.md",
    },
    reviewer: {
      ...role("workhorse", { sol: { default: "medium" }, sonnet: { default: "medium" } }),
      brief: "roles/reviewer.md",
    },
  },
  reviewer: { prefer: ["sonnet", "sol"], requireDifferentProvider: true },
};

/** A current policy as it was saved before one reviewer list: a Spec list and a retired council switch. */
const splitForm = (manifest: AgentPolicyManifestType, council?: boolean) => {
  const encoded = encodeManifest(manifest);
  const { reviewer } = encoded.roles;
  return {
    ...encoded,
    roles: {
      ...encoded.roles,
      reviewer: {
        ...reviewer,
        specList: reviewer.list,
        ...(council === undefined ? {} : { council }),
      },
    },
  };
};

/** A current policy as it was saved before `implementer`: the three writing roles in its place. */
const writerForm = (manifest: AgentPolicyManifestType) => {
  const { implementer, ...roles } = splitForm(manifest).roles;
  const writer = (name: string, taskClasses: ReadonlyArray<string>) => ({
    ...implementer,
    brief: `roles/${name}.md`,
    taskClasses,
  });
  return {
    ...splitForm(manifest),
    roles: {
      ...roles,
      "chore-worker": writer("chore-worker", ["non-ui"]),
      "implementation-worker": writer("implementation-worker", ["non-ui"]),
      "ui-worker": writer("ui-worker", ["ui", "mixed"]),
    },
  };
};

describe("AgentPolicyManifest", () => {
  it("reads a version 1 policy as one ordered list per role", () => {
    const manifest = decodeManifest(legacy);
    expect(manifest.version).toBe(2);
    // Preference first, then the rest of the pool; effort is the role's default.
    expect(manifest.lists["advisor"]).toEqual([
      { model: "opus", effort: "high" },
      { model: "sonnet", effort: "high" },
    ]);
    // A restriction on every class narrows the role to its allowed models.
    expect(manifest.lists["browser"]).toEqual([{ model: "haiku", effort: "medium" }]);
    // A retired demanding effort chooses no model.
    expect(manifest.roles.implementer).not.toHaveProperty("large");
    // The three writing roles read as one implementer on the implementation worker's list.
    expect(manifest.roles.implementer).toMatchObject({
      list: "implementation-worker",
      brief: "roles/implementer.md",
      sourceAccess: "scoped-write",
      toolProfile: "implementation",
      taskClasses: ["non-ui", "ui", "mixed"],
    });
    for (const name of ["chore-worker", "implementation-worker", "ui-worker"])
      expect(encodeManifest(manifest).roles).not.toHaveProperty(name);
    // The reviewer keeps its order; a requirement becomes a preference.
    const reviewerList = manifest.lists["reviewer"];
    expect(Array.isArray(reviewerList) ? reviewerList.map((entry) => entry.model) : null).toEqual([
      "sonnet",
      "sol",
    ]);
    expect(manifest.roles["reviewer"]).toMatchObject({
      list: "reviewer",
      brief: "roles/reviewer.md",
      preferOtherAuthorProvider: true,
    });
    expect(manifest.roles.reviewer).not.toHaveProperty("specList");
    // It is written back only in the current version.
    expect(encodeManifest(manifest).version).toBe(2);
  });

  it("preserves exact split reviewer lists and decodes stored snapshots", () => {
    const current = writerForm(decodeManifest(legacy));
    const { reviewer, ...roles } = current.roles;
    const split = {
      ...current,
      lists: {
        ...current.lists,
        changes: [
          { model: "sol", effort: "medium" },
          { model: "sonnet", effort: "low" },
        ],
        specs: [
          { model: "opus", effort: "high" },
          { model: "sol", effort: "high" },
        ],
      },
      roles: {
        ...roles,
        "ticket-reviewer": {
          ...reviewer,
          list: "changes",
          brief: "roles/ticket-reviewer.md",
          preferOtherAuthorProvider: false,
        },
        "spec-reviewer": {
          ...reviewer,
          list: "specs",
          brief: "roles/spec-reviewer.md",
          preferOtherAuthorProvider: true,
        },
      },
    };
    const merged = decodeManifest(split);
    // The Spec list's models in order, then the change list's others, at the Spec list's effort.
    expect(merged.lists[merged.roles.reviewer.list]).toEqual([
      { model: "opus", effort: "high" },
      { model: "sol", effort: "high" },
      { model: "sonnet", effort: "low" },
    ]);
    expect(merged.lists).not.toHaveProperty("changes");
    expect(merged.lists).not.toHaveProperty("specs");
    expect(merged.roles.reviewer.preferOtherAuthorProvider).toBe(true);
    expect(encodeManifest(merged).roles).not.toHaveProperty("spec-reviewer");
    expect(encodeManifest(merged).roles).not.toHaveProperty("ticket-reviewer");
    const brief = { hash: "b".repeat(64), text: "Spec rubric" };
    const snapshot = decodeSnapshot({
      hash: "a".repeat(64),
      sourceRevision: "stored",
      manifest: split,
      briefs: Object.fromEntries(
        Object.keys(split.roles).map((name) => [
          name,
          name === "ticket-reviewer" ? { ...brief, text: "Change rubric" } : brief,
        ]),
      ),
    });
    expect(snapshot.briefs.reviewer).toEqual(brief);
    expect(snapshot.manifest).toEqual(merged);
    expect(
      decodeManifestExit({
        ...split,
        roles: {
          ...split.roles,
          "spec-reviewer": { ...split.roles["spec-reviewer"], sourceAccess: "scoped-write" },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("reads a reviewer's change and Spec lists as one list, dropping a retired council", () => {
    const manifest = decodeManifest(legacy);
    const split = splitForm(manifest, true);
    const lists = {
      ...split.lists,
      changes: [
        { model: "haiku", effort: "low" },
        { model: "sol", effort: "medium" },
      ],
      specs: [
        { model: "sol", effort: "high" },
        { model: "opus", effort: "high" },
      ],
    };
    const policy = (council: boolean | undefined) => ({
      ...split,
      lists,
      roles: {
        ...split.roles,
        // The advisor shares the change list, so it must keep it as it was.
        advisor: { ...split.roles.advisor, list: "changes" },
        reviewer: {
          ...split.roles.reviewer,
          list: "changes",
          specList: "specs",
          ...(council === undefined ? { council: undefined } : { council }),
        },
      },
    });
    const on = decodeManifest(policy(true));
    expect(on.lists["changes"]).toEqual(lists.changes);
    expect(on.lists).not.toHaveProperty("specs");
    expect(on.roles.advisor.list).toBe("changes");
    expect(on.roles.reviewer.list).not.toBe("changes");
    expect(on.lists[on.roles.reviewer.list]).toEqual([
      { model: "sol", effort: "high" },
      { model: "opus", effort: "high" },
      { model: "haiku", effort: "low" },
    ]);
    expect(on.roles.reviewer).not.toHaveProperty("council");
    expect(decodeManifest(policy(false)).roles.reviewer).not.toHaveProperty("council");
    expect(decodeManifest(policy(undefined)).roles.reviewer).not.toHaveProperty("council");
    // One shared list for both kinds of review stays where it is.
    expect(decodeManifest(split).roles.reviewer.list).toBe(manifest.roles.reviewer.list);
    // The current shape never carries a Spec list, so it cannot silently drop one.
    const current = encodeManifest(on);
    expect(current.roles.reviewer).not.toHaveProperty("specList");
    expect(
      decodeManifestExit({
        ...current,
        roles: {
          ...current.roles,
          reviewer: { ...current.roles.reviewer, council: undefined, specList: "missing" },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("drops a retired council from a saved policy, and lets only the reviewer set a wrap-up", () => {
    const manifest = encodeManifest(decodeManifest(legacy));
    const edit = (name: "reviewer" | "advisor", extra: object) =>
      decodeManifestExit({
        ...manifest,
        roles: { ...manifest.roles, [name]: { ...manifest.roles[name], ...extra } },
      })._tag;
    for (const council of [["sonnet", "sol"], [], ["opus"], true]) {
      const saved = { ...manifest.roles.reviewer, council };
      const decoded = decodeManifest({
        ...manifest,
        roles: { ...manifest.roles, reviewer: saved },
      });
      expect(decoded.roles.reviewer).not.toHaveProperty("council");
      expect(encodeManifest(decoded).roles.reviewer).not.toHaveProperty("council");
    }
    expect(edit("reviewer", { wrapUpAfterToolCalls: 40 })).toBe("Success");
    expect(edit("reviewer", { wrapUpAfterToolCalls: 0 })).toBe("Failure");
    expect(edit("advisor", { wrapUpAfterToolCalls: 40 })).toBe("Failure");
  });

  it("keeps change-role exceptions when old reviewers disagree", () => {
    const current = writerForm(decodeManifest(legacy));
    const { reviewer, ...roles } = current.roles;
    const change = {
      ...reviewer,
      brief: "roles/ticket-reviewer.md",
      large: { model: "sol", effort: "high" },
      callers: { opus: "sol" },
    };
    const spec = {
      ...reviewer,
      brief: "roles/spec-reviewer.md",
      large: { model: "sonnet", effort: "high" },
      callers: { opus: "sonnet" },
    };
    const merged = decodeManifest({
      ...current,
      roles: { ...roles, "ticket-reviewer": change, "spec-reviewer": spec },
    });
    expect(merged.roles.reviewer).not.toHaveProperty("large");
    expect(merged.roles.reviewer.callers).toEqual(change.callers);
    expect(merged.lists).toEqual(current.lists);
  });

  it("refuses a role whose caller model is outside its list", () => {
    const manifest = encodeManifest(decodeManifest(legacy));
    const edit = (roleEdit: object) =>
      decodeManifestExit({
        ...manifest,
        roles: { ...manifest.roles, advisor: { ...manifest.roles.advisor, ...roleEdit } },
      });
    // A retired large-task model loads and is ignored, even one outside the list.
    const retired = edit({ large: { model: "haiku", effort: "high" } });
    expect(retired._tag).toBe("Success");
    if (retired._tag === "Success") expect(retired.value.roles.advisor).not.toHaveProperty("large");
    expect(edit({ callers: { sonnet: "opus" } })._tag).toBe("Success");
    expect(edit({ callers: { sonnet: "haiku" } })._tag).toBe("Failure");
    expect(edit({ preferOtherAuthorProvider: true })._tag).toBe("Failure");
  });

  it("reads a policy without the optional scout, and a scout as a read-only web researcher", () => {
    const manifest = encodeManifest(decodeManifest(legacy));
    expect(decodeManifest(manifest).roles.scout).toBeUndefined();
    const scout = (edit: object) =>
      decodeManifestExit({
        ...manifest,
        roles: {
          ...manifest.roles,
          scout: {
            list: "advisor",
            brief: "roles/scout.md",
            sourceAccess: "read-only",
            toolProfile: "source-reader",
            taskClasses: ["non-ui", "ui", "mixed"],
            ...edit,
          },
        },
      });
    // A scout saved before it took over web research reads with the web research profile.
    const saved = scout({});
    expect(saved._tag === "Success" && saved.value.roles.scout?.toolProfile).toBe("web-research");
    expect(scout({ toolProfile: "web-research" })._tag).toBe("Success");
    expect(scout({ sourceAccess: "scoped-write" })._tag).toBe("Failure");
    expect(scout({ toolProfile: "phi" })._tag).toBe("Failure");
  });

  it("reads a policy without the retired researcher and keeps a saved one read-only", () => {
    const manifest = encodeManifest(decodeManifest(legacy));
    expect(decodeManifest(manifest).roles.researcher).toBeUndefined();
    const researcher = (edit: object) =>
      decodeManifestExit({
        ...manifest,
        lists: {
          ...decodeManifest(legacy).lists,
          researcher: [{ model: "haiku", effort: "high" }],
        },
        roles: {
          ...manifest.roles,
          researcher: {
            list: "researcher",
            brief: "roles/researcher.md",
            sourceAccess: "read-only",
            toolProfile: "web-research",
            taskClasses: ["non-ui", "ui", "mixed"],
            ...edit,
          },
        },
      });
    expect(researcher({})._tag).toBe("Success");
    expect(researcher({ toolProfile: "source-reader" })._tag).toBe("Failure");
    expect(researcher({ sourceAccess: "scoped-write" })._tag).toBe("Failure");
    // Web access never comes with source writes, whichever role asks for it.
    expect(
      decodeManifestExit({
        ...manifest,
        roles: {
          ...manifest.roles,
          implementer: { ...manifest.roles.implementer, toolProfile: "web-research" },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("reads a saved Phi-driving UI writer as an implementation writer with bounded browser tasks", () => {
    const manifest = splitForm(decodeManifest(legacy));
    const saved = {
      ...manifest,
      roles: {
        ...manifest.roles,
        implementer: { ...manifest.roles.implementer, toolProfile: "implementation-phi" },
      },
    };
    const implementer = decodeManifest(saved).roles.implementer;
    expect(implementer.toolProfile).toBe("implementation");
    expect(implementer.browserTasks).toBe(true);
    expect(encodeManifest(decodeManifest(saved)).roles.implementer.toolProfile).toBe(
      "implementation",
    );
    // A stored version 1 policy reads the same way.
    const v1 = decodeManifest({
      ...legacy,
      roles: {
        ...legacy.roles,
        "ui-worker": { ...legacy.roles["ui-worker"], toolProfile: "implementation-phi" },
      },
    });
    expect(v1.roles.implementer).toMatchObject({
      toolProfile: "implementation",
      browserTasks: true,
    });
    // Bounded browser tasks are still only for the roles that may hold them.
    expect(
      decodeManifestExit({
        ...manifest,
        roles: {
          ...manifest.roles,
          advisor: { ...manifest.roles.advisor, toolProfile: "implementation-phi" },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("reads a policy without ui-verifier, and a save can set neither it, researcher nor implementation-phi", () => {
    const manifest = encodeManifest(decodeManifest(legacy));
    const { "ui-verifier": _retired, ...roles } = manifest.roles;
    const current = { ...manifest, roles };
    expect(decodeManifest(current).roles["ui-verifier"]).toBeUndefined();
    const decodeEdit = Schema.decodeUnknownExit(AgentPolicyManifestEdit, {
      onExcessProperty: "error",
    });
    expect(decodeEdit(current)._tag).toBe("Success");
    expect(decodeEdit(manifest)._tag).toBe("Failure");
    expect(
      decodeEdit({
        ...current,
        lists: { ...current.lists, researcher: [{ model: "haiku", effort: "high" }] },
        roles: {
          ...roles,
          researcher: {
            list: "researcher",
            brief: "roles/researcher.md",
            sourceAccess: "read-only",
            toolProfile: "web-research",
            taskClasses: ["non-ui"],
          },
        },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeEdit({
        ...current,
        roles: {
          ...roles,
          implementer: { ...roles.implementer, toolProfile: "implementation-phi" },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("keeps the owner's hidden tools a manifest carries, a save included", () => {
    const hidden = ["*pull_request*", "t3_job_*", "create_threads"];
    const current = encodeManifest(decodeManifest(legacy));
    expect(current.hiddenTools).toBeUndefined();
    const manifest = encodeManifest(decodeManifest({ ...current, hiddenTools: hidden }));
    expect(manifest.hiddenTools).toEqual(hidden);
    // A policy save carries it: the edit keeps the field, an excess property still fails.
    const edit = Schema.decodeUnknownSync(AgentPolicyManifestEdit, {
      onExcessProperty: "error",
    });
    // As a save does it: the retired role is dropped, and the hidden list stays.
    const { "ui-verifier": _retired, ...roles } = manifest.roles;
    expect(edit({ ...manifest, roles }).hiddenTools).toEqual(hidden);
    expect(() => decodeManifest({ ...current, hiddenTools: [""] })).toThrow();
  });

  it("matches hidden tool patterns by bare name and `*` run", () => {
    const hidden = ["*pull_request*", "t3_job_*", "create_threads"];
    expect(hidesTool(hidden, "link_pull_request")).toBe(true);
    expect(hidesTool(hidden, "list_thread_pull_requests")).toBe(true);
    expect(hidesTool(hidden, "t3_job_enroll")).toBe(true);
    expect(hidesTool(hidden, "create_threads")).toBe(true);
    expect(hidesTool(hidden, "delegate_task")).toBe(false);
    expect(hidesTool(hidden, "create_threads_extra")).toBe(false);
    expect(hidesTool(hidden, "t3_jobs_list")).toBe(false);
    // Nothing listed hides nothing; a pattern is a bare tool name, not a regex.
    expect(hidesTool([], "link_pull_request")).toBe(false);
    expect(hidesTool(["link.pull_request"], "link_pull_request")).toBe(false);
  });

  it("grants bounded browser tasks only to writers and the reviewer, and never by request", () => {
    const manifest = encodeManifest(decodeManifest(legacy));
    const granting = (name: keyof typeof manifest.roles) =>
      decodeManifestExit({
        ...manifest,
        roles: { ...manifest.roles, [name]: { ...manifest.roles[name], browserTasks: true } },
      })._tag;
    for (const name of ["implementer", "reviewer"] as const)
      expect(granting(name), name).toBe("Success");
    for (const name of ["advisor", "browser", "ui-verifier"] as const)
      expect(granting(name), name).toBe("Failure");
    // A policy without the field keeps every role without the grant.
    expect(decodeManifest(legacy).roles.reviewer.browserTasks).toBeUndefined();
    expect(grantsBrowserTasks("reviewer", { browserTasks: true })).toBe(true);
    expect(grantsBrowserTasks("scout", { browserTasks: true })).toBe(false);
    expect(grantsBrowserTasks("reviewer", {})).toBe(false);
    // A delegation request cannot carry the grant onto its task.
    const request = decodeRequest({
      role: "reviewer",
      taskClass: "non-ui",
      workId: "work",
      attemptId: "attempt",
      workspacePath: "/workspace",
      browserTasks: true,
    });
    expect("browserTasks" in request).toBe(false);
  });

  it("accepts optional effort overrides and rejects stale effort on models without one", () => {
    const manifest = decodeManifest(legacy);
    const advisorList = Array.isArray(manifest.lists.advisor) ? manifest.lists.advisor : [];
    const withPi = {
      ...manifest,
      models: {
        ...manifest.models,
        deepseek: { driverKind: "pi", model: "deepseek-v4" },
      },
      lists: {
        ...manifest.lists,
        advisor: [...advisorList, { model: "deepseek" }],
      },
    };
    expect(decodeManifestExit(withPi)._tag).toBe("Success");
    // Omitting effort on a model that offers one is valid and falls back to the model's default.
    expect(
      decodeManifestExit({
        ...manifest,
        lists: {
          ...manifest.lists,
          advisor: advisorList.map((entry, index) =>
            index === 0 ? { model: entry.model } : entry,
          ),
        },
      })._tag,
    ).toBe("Success");
    // A stale effort on a model that lost its effort setting is refused.
    expect(
      decodeManifestExit({
        ...withPi,
        lists: {
          ...withPi.lists,
          advisor: [...advisorList, { model: "deepseek", effort: "high" }],
        },
      })._tag,
    ).toBe("Failure");
  });

  it("validates favorite-sourced model lists with exclusions and effort overrides", () => {
    const manifest = decodeManifest(legacy);
    const favoritePolicy = {
      ...manifest,
      lists: {
        ...manifest.lists,
        reviewer: {
          source: "favorites" as const,
          exclude: ["opus"],
          overrides: [{ model: "sol", effort: "high" }],
        },
      },
    };
    expect(decodeManifestExit(favoritePolicy)._tag).toBe("Success");
    // Excluding an unknown alias fails.
    expect(
      decodeManifestExit({
        ...favoritePolicy,
        lists: {
          ...favoritePolicy.lists,
          reviewer: { source: "favorites" as const, exclude: ["unknown"] },
        },
      })._tag,
    ).toBe("Failure");
    // Overriding an excluded alias fails.
    expect(
      decodeManifestExit({
        ...favoritePolicy,
        lists: {
          ...favoritePolicy.lists,
          reviewer: {
            source: "favorites" as const,
            exclude: ["sol"],
            overrides: [{ model: "sol", effort: "high" }],
          },
        },
      })._tag,
    ).toBe("Failure");
    // An override without an explicit effort fails (use default by omitting the override).
    expect(
      decodeManifestExit({
        ...favoritePolicy,
        lists: {
          ...favoritePolicy.lists,
          reviewer: {
            source: "favorites" as const,
            overrides: [{ model: "sol" }],
          },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("reads a stored version 1 snapshot with its reviewer brief", () => {
    const brief = { hash: "b".repeat(64), text: "Brief\n" };
    const snapshot = decodeSnapshot({
      hash: "a".repeat(64),
      sourceRevision: "2026-10-15.2",
      manifest: legacy,
      briefs: Object.fromEntries(Object.keys(legacy.roles).map((name) => [name, brief])),
    });
    expect(snapshot.briefs.reviewer).toEqual(brief);
    // implementer takes the implementation worker's brief; the retired briefs stay readable.
    expect(snapshot.briefs.implementer).toEqual(brief);
    expect(snapshot.briefs["ui-worker"]).toEqual(brief);
  });
});

describe("AgentTaskRequest", () => {
  const recorded = {
    role: "reviewer",
    taskClass: "non-ui",
    workId: "work",
    attemptId: "attempt",
    workspacePath: "/workspace",
  };
  const review = (scope: string) => ({
    scope,
    baseRevision: "base",
    includedChanges: ["change"],
    coverage: "complete",
  });

  it("normalizes every stored reviewer request and binding without changing its scope", () => {
    for (const role of ["reviewer", "ticket-reviewer", "spec-reviewer"]) {
      for (const scope of [undefined, "change", "spec"]) {
        const input = {
          ...recorded,
          role,
          ...(scope === undefined ? {} : { review: review(scope) }),
        };
        const request = decodeRequest(input);
        expect(request.role).toBe("reviewer");
        expect(request.review?.scope).toBe(scope);
        const binding = decodeBinding({
          ...input,
          requestFingerprint: "a".repeat(64),
          policyHash: "b".repeat(64),
          policyRevision: "policy",
          briefHash: "c".repeat(64),
          sourceAccess: "read-only",
          toolProfile: "source-reader",
          requested: { instanceId: "codex", model: "model" },
          assigned: null,
          effective: { instanceId: "codex", model: "model" },
        });
        expect(binding.role).toBe("reviewer");
        expect(binding.review?.scope).toBe(scope);
        expect(encodeBinding(binding).role).toBe("reviewer");
      }
    }
  });

  it("reads a binding stored with the retired external owner, dropping it", () => {
    const binding = decodeBinding({
      ...recorded,
      requestFingerprint: "a".repeat(64),
      policyHash: "b".repeat(64),
      policyRevision: "policy",
      briefHash: "c".repeat(64),
      sourceAccess: "read-only",
      toolProfile: "source-reader",
      requested: { instanceId: "codex", model: "model" },
      assigned: null,
      effective: { instanceId: "codex", model: "model" },
      externalOwner: {
        environmentId: "environment",
        clientSessionId: "session",
        externalSessionKey: "d".repeat(64),
        projectId: "project",
        ceiling: "full-access",
      },
    });
    expect(binding.role).toBe("reviewer");
    expect(binding).not.toHaveProperty("externalOwner");
    expect(encodeBinding(binding)).not.toHaveProperty("externalOwner");
  });

  it("drops a retired council and council seat from a stored review request", () => {
    const request = decodeRequest({
      ...recorded,
      review: { ...review("spec"), council: false, councilSeat: "openai" },
    });
    expect(request.review).not.toHaveProperty("council");
    expect(request.review).not.toHaveProperty("councilSeat");
    const encoded = encodeRequest(request);
    expect(encoded.review).not.toHaveProperty("council");
    expect(encoded.review).not.toHaveProperty("councilSeat");
  });
});

describe("retired writing roles", () => {
  it("read every saved or requested writer name as implementer, keeping its task class", () => {
    for (const [role, taskClass] of [
      ["chore-worker", "non-ui"],
      ["implementation-worker", "mixed"],
      ["ui-worker", "ui"],
    ] as const) {
      const request = decodeRequest({
        role,
        taskClass,
        workId: "work",
        attemptId: "attempt",
        workspacePath: "/workspace",
      });
      expect([request.role, request.taskClass]).toEqual(["implementer", taskClass]);
      expect(encodeRequest(request).role).toBe("implementer");
      expect(decodeStoredRole(role)).toBe("implementer");
    }
  });

  it("read a saved or requested researcher as a scout", () => {
    const request = decodeRequest({
      role: "researcher",
      taskClass: "non-ui",
      workId: "work",
      attemptId: "attempt",
      workspacePath: "/workspace",
      stance: "flexible",
    });
    expect([request.role, request.stance]).toEqual(["scout", "implement"]);
    expect(decodeStoredRole("researcher")).toBe("scout");
  });
});

describe("delegation stance", () => {
  it("defaults to Auto and round-trips an explicit Auto choice and model default", () => {
    expect(DEFAULT_DELEGATION_STANCE).toBe("auto");
    const choice = { stance: "auto", chosenBy: "owner" } as const;
    const encoded = encodeStanceChoice(choice);
    expect(encoded).toEqual(choice);
    expect(decodeStanceChoice(encoded)).toEqual(choice);

    const manifest = decodeManifest({
      ...legacy,
      models: { ...legacy.models, sol: { ...legacy.models.sol, defaultStance: "auto" } },
    });
    const saved = encodeManifest(manifest);
    expect(saved.models.sol?.defaultStance).toBe("auto");
    expect(decodeManifest(saved).models.sol?.defaultStance).toBe("auto");
  });

  it("round-trips an agent's Orchestrate promotion", () => {
    const choice = { stance: "orchestrate", chosenBy: "agent" } as const;
    expect(decodeStanceChoice(encodeStanceChoice(choice))).toEqual(choice);
  });

  it("accepts Auto on new delegation requests without reintroducing Flexible", () => {
    const task = {
      role: "implementer",
      taskClass: "non-ui",
      workId: "work",
      attemptId: "attempt",
      workspacePath: "/workspace",
    };
    const decodeWire = Schema.decodeUnknownSync(AgentTaskWireRequest);
    expect(decodeWire({ ...task, stance: "auto" }).stance).toBe("auto");
    expect(() => decodeWire({ ...task, stance: "flexible" })).toThrow();
    expect(decodeRequest({ ...task, stance: "flexible" }).stance).toBe("implement");
  });

  it("reads a stored flexible stance as implement, on a thread's choice and a model's default", () => {
    expect(decodeStanceChoice({ stance: "flexible", chosenBy: "owner" })).toEqual({
      stance: "implement",
      chosenBy: "owner",
    });
    const manifest = encodeManifest(decodeManifest(legacy));
    const [alias, binding] = Object.entries(manifest.models)[0]!;
    const decoded = decodeManifest({
      ...manifest,
      models: { ...manifest.models, [alias]: { ...binding, defaultStance: "flexible" } },
    });
    expect(decoded.models[alias]?.defaultStance).toBe("implement");
  });
});

describe("agentTaskTopic", () => {
  it("drops the role prefix T3 gives a managed task's title", () => {
    expect(agentTaskTopic("Implementer · Smoke edit", "implementer")).toBe("Smoke edit");
    expect(agentTaskTopic("Advisor", "advisor")).toBe("");
    expect(agentTaskTopic("Ticket reviewer · Smoke edit", "reviewer")).toBe("Smoke edit");
    expect(agentTaskTopic("Spec reviewer · Smoke edit", "reviewer")).toBe("Smoke edit");
    expect(agentTaskTopic("Reviewer · Smoke edit", "reviewer")).toBe("Smoke edit");
  });

  it("drops a role the caller named itself, even under T3's own prefix", () => {
    expect(agentTaskTopic("Scout: Map the preview path", "scout")).toBe("Map the preview path");
    expect(agentTaskTopic("Scout · Scout: Map the preview path", "scout")).toBe(
      "Map the preview path",
    );
    expect(agentTaskTopic("Reviewer · Reviewer · YS-1503 Spec review · solo", "reviewer")).toBe(
      "YS-1503 Spec review · solo",
    );
  });

  it("keeps a title that does not start with the role's label", () => {
    expect(agentTaskTopic("Advisor · Smoke edit", "implementer")).toBe("Advisor · Smoke edit");
    expect(agentTaskTopic("Scout-led migration", "scout")).toBe("Scout-led migration");
  });
});

it("retains typed browser selection through the task request wire round trip", () => {
  const input = {
    role: "browser",
    taskClass: "ui",
    workId: "work",
    attemptId: "one",
    workspacePath: "/workspace",
    browser: { backend: "phi", phiLane: "agents" },
  };
  const decoded = decodeRequest(input);
  expect(decoded.browser).toEqual(input.browser);
  expect(decodeRequest(encodeRequest(decoded)).browser).toEqual(input.browser);
  expect(decodeRequest({ ...input, browser: { backend: "integrated" } }).browser).toEqual({
    backend: "integrated",
  });
});

describe("modelMaker", () => {
  it("names who made a model, whichever connection serves it", () => {
    expect(modelMaker({ driverKind: "codex", model: "gpt-6-astra" })).toBe("openai");
    expect(modelMaker({ driverKind: "claudeAgent", model: "claude-sonnet-5-5" })).toBe("anthropic");
    expect(modelMaker({ driverKind: "pi", model: "opencode-go/gemini-4-argon" })).toBe("google");
    expect(modelMaker({ driverKind: "pi", model: "openrouter/openai/gpt-6.1-terra" })).toBe(
      "openai",
    );
    expect(modelMaker({ driverKind: "pi", model: "openrouter/moonshotai/kimi-k3.1-pro" })).toBe(
      "moonshot",
    );
    expect(modelMaker({ driverKind: "opencode", model: "opencode-go/deepseek-v4.1-flash" })).toBe(
      "deepseek",
    );
    expect(modelMaker({ driverKind: "pi", model: "openrouter/openai/o3" })).toBe("openai");
    // An unknown family falls back to its gateway vendor or driver's maker, then to the slug's own family.
    expect(modelMaker({ driverKind: "codex", model: "astra-preview" })).toBe("openai");
    expect(modelMaker({ driverKind: "opencode", model: "opencode/crouton-alpha-free" })).toBe(
      "crouton",
    );
  });
});

describe("AgentTaskBinding", () => {
  const binding = (role: string, sourceAccess: string, toolProfile: string, extra: object = {}) =>
    decodeBinding({
      ...extra,
      role,
      taskClass: "ui",
      workId: "work",
      attemptId: "attempt",
      workspacePath: "/workspace",
      requestFingerprint: "a".repeat(64),
      policyHash: "b".repeat(64),
      policyRevision: "policy",
      briefHash: "c".repeat(64),
      sourceAccess,
      toolProfile,
      requested: { instanceId: "codex", model: "model" },
      assigned: null,
      effective: { instanceId: "codex", model: "model" },
    });

  it("resumes a UI worker bound to Phi with bounded browser tasks and no Phi", () => {
    const writer = binding("ui-worker", "scoped-write", "implementation-phi");
    expect([writer.role, writer.taskClass]).toEqual(["implementer", "ui"]);
    expect([writer.toolProfile, writer.browserTasks]).toEqual(["implementation", true]);
    expect(encodeBinding(writer).toolProfile).toBe("implementation");
    const reader = binding("ui-worker", "read-only", "phi");
    expect([reader.toolProfile, reader.browserTasks]).toEqual(["source-reader", true]);
    // A UI worker that selected Phi resumes without the selection, which it may no longer make.
    const selected = binding("ui-worker", "scoped-write", "implementation-phi", {
      browser: { backend: "phi", phiLane: "agents" },
    });
    expect(selected.browser).toBeUndefined();
    expect(binding("browser", "read-only", "phi", { browser: { backend: "phi" } }).browser).toEqual(
      { backend: "phi" },
    );
    // The browser roles keep their browser.
    for (const role of ["browser", "ui-verifier"]) {
      const browser = binding(role, "read-only", "phi");
      expect([browser.toolProfile, browser.browserTasks]).toEqual(["phi", undefined]);
    }
  });
});
