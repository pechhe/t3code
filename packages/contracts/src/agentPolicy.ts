import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import {
  EnvironmentId,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  DelegationStance,
  ResolvedDelegationStance,
  StoredDelegationStance,
} from "./delegationStance.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { BrowserBackend, PhiBrowserLane } from "./browserBackend.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderOptionSelections } from "./model.ts";

export const AgentRole = Schema.Literals([
  "implementer",
  "browser",
  "ui-verifier",
  "advisor",
  "reviewer",
  "scout",
  "lead",
]);
export type AgentRole = typeof AgentRole.Type;
export const AGENT_ROLE_GUIDANCE = {
  scout:
    "Map unfamiliar code, or answer a question about a library, API or product from primary sources, when a separate investigation saves context; keep narrow lookups local.",
  browser: "Drive an authorised page or device task without editing source.",
  "ui-verifier": "Check the running app without editing source.",
  reviewer: "Independently judge pinned work against its requirements and repository standards.",
  advisor:
    "Give a solo lead an independent diagnosis or consequential second opinion; delegated workers normally consult their parent.",
  implementer:
    "Complete bounded implementation within a settled scope and interface; given a Spec as forgeItem, own it through delivery.",
  lead: "Own one Spec under its orchestrator, including implementation, integration and delivery.",
} as const satisfies Record<AgentRole, string>;
/**
 * The three writing roles `implementer` replaced. Saved policies, snapshots, tasks and records
 * still carry them, and callers may still pass them; each reads as `implementer`, task class kept.
 */
export const RetiredWriterRole = Schema.Literals([
  "chore-worker",
  "implementation-worker",
  "ui-worker",
]);
export type RetiredWriterRole = typeof RetiredWriterRole.Type;
const isRetiredWriterRole = Schema.is(RetiredWriterRole);
/** How a managed task's thread title names its role: `<label> · <topic>`. */
export const AGENT_ROLE_TITLE_LABEL = {
  implementer: "Implementer",
  browser: "Browser",
  "ui-verifier": "UI verifier",
  advisor: "Advisor",
  reviewer: "Reviewer",
  scout: "Scout",
  lead: "Spec lead",
} as const satisfies Record<AgentRole, string>;
/**
 * Every word a title may name a role with: the labels above, the reviewer variants, and the
 * caller words titles carry from before T3 named the role itself.
 */
export const AGENT_TASK_TITLE_LABELS: ReadonlyArray<string> = [
  ...Object.values(AGENT_ROLE_TITLE_LABEL),
  "Ticket reviewer",
  "Spec reviewer",
  "Researcher",
  "Lead",
  "Worker",
  "Solo",
  "Chat",
];
/** What a caller writes after the role word when it names the task itself: `Scout · x`, `Scout: x`. */
const ROLE_LABEL_SEPARATOR = /^\s*(?:·|:|–|—|-)\s+/;
const startsWithLabel = (title: string, label: string): boolean =>
  title.length >= label.length &&
  title.slice(0, label.length).toLowerCase() === label.toLowerCase();
/**
 * A title without the role labels it repeats, for places that show the role themselves. Empty when
 * the title names only a role; unchanged when it starts with none. A title may name the role twice,
 * as when a caller wrote `Scout: x` into a title T3 then labelled.
 */
export const withoutAgentRolePrefix = (title: string, labels: ReadonlyArray<string>): string => {
  let topic = title;
  for (;;) {
    const label = labels.find((candidate) => startsWithLabel(topic, candidate));
    if (label === undefined) return topic;
    if (topic.length === label.length) return "";
    const separator = ROLE_LABEL_SEPARATOR.exec(topic.slice(label.length));
    if (separator === null) return topic;
    topic = topic.slice(label.length + separator[0].length);
  }
};
/**
 * A managed task's title without its own role prefix, for places that already show the role as
 * a chip. Empty when the title names only the role; unchanged when it lacks the prefix.
 */
export const agentTaskTopic = (title: string, role: AgentRole): string =>
  withoutAgentRolePrefix(
    title,
    role === "reviewer"
      ? [AGENT_ROLE_TITLE_LABEL[role], "Ticket reviewer", "Spec reviewer"]
      : [AGENT_ROLE_TITLE_LABEL[role]],
  );
/**
 * A `lead` task runs one Spec under a top-level thread's runtime policy; every other role is a leaf
 * under its task's policy. This is lifecycle only: what a task may call comes from
 * `isReadOnlyTask`, and every editor may call the same things.
 */
export const isLeafAgentTask = (task: { readonly role: AgentRole } | undefined) =>
  task !== undefined && task.role !== "lead";
/** Which of the two permission classes a task is in; a thread with no task is an editor. */
export const isReadOnlyTask = (
  task: { readonly sourceAccess: "read-only" | "scoped-write" } | undefined,
) => task?.sourceAccess === "read-only";
/**
 * Roles that are read-only whatever the policy says, so a read-only agent may delegate them
 * without resolving a role. `validManifest` holds the policy to this; a writing role the policy
 * narrows to read-only is read-only too, which is how a policy revokes its writes.
 */
export const READ_ONLY_ROLES: ReadonlySet<AgentRole> = new Set([
  "browser",
  "ui-verifier",
  "advisor",
  "reviewer",
  "scout",
]);
/** A subagent thread other than a `lead` task: it reports its result to its parent. */
export const isLeafSubagentThread = (thread: {
  readonly lineage: { readonly relationshipToParent: string | null };
  readonly agentTask?: { readonly role: AgentRole } | undefined;
}) => thread.lineage.relationshipToParent === "subagent" && thread.agentTask?.role !== "lead";
/** The roles that judge pinned work: fresh-context, read-only and scoped by `review`. */
export const isReviewerRole = (role: AgentRole) => role === "reviewer";
/**
 * The managed roles a policy may grant bounded browser tasks: the writers and the independent
 * reviewer. Consulting roles never get them, and the browser roles keep their own endpoint.
 */
export const BOUNDED_BROWSER_ROLES: ReadonlySet<AgentRole> = new Set([
  "implementer",
  "lead",
  "reviewer",
]);
/** Whether a role's policy grants its tasks bounded browser tasks; recorded on the binding. */
export const grantsBrowserTasks = (
  role: AgentRole,
  policy: { readonly browserTasks?: boolean | undefined },
): boolean => policy.browserTasks === true && BOUNDED_BROWSER_ROLES.has(role);
/** The read-only roles that answer the lead's questions rather than produce work. */
export const isConsultingRole = (role: AgentRole) => role === "advisor" || role === "scout";
/**
 * The coarse kind that trials, categories and reports already group delegated work by. The
 * canonical role is carried beside it, never in its place.
 */
export const AGENT_ROLE_COARSE_KIND = {
  implementer: "implementation",
  browser: "test",
  "ui-verifier": "test",
  advisor: "research",
  reviewer: "review",
  scout: "research",
  lead: "implementation",
} as const satisfies Record<AgentRole, string>;

export const AgentTaskClass = Schema.Literals(["non-ui", "ui", "mixed"]);
export type AgentTaskClass = typeof AgentTaskClass.Type;

const Alias = TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/));
const Aliases = Schema.Array(Alias).check(
  Schema.makeFilter((values) => new Set(values).size === values.length),
);
const BriefPath = TrimmedNonEmptyString.check(Schema.isPattern(/^roles\/[a-z][a-z0-9-]*\.md$/));
const SourceAccess = Schema.Literals(["read-only", "scoped-write"]);
/**
 * `web-research` reads source like `source-reader` and may also search and fetch the web.
 * `phi` reads source and drives a managed browser, integrated or Phi: the browser role's.
 */
export const AgentToolProfile = Schema.Literals([
  "source-reader",
  "implementation",
  "phi",
  "web-research",
]);
export type AgentToolProfile = typeof AgentToolProfile.Type;
/**
 * The retired UI-writer profile that also drove Phi. Saved policies, snapshots and task
 * bindings still carry it; it reads back as `implementation` with bounded browser tasks.
 */
const RetiredWriterProfile = Schema.Literal("implementation-phi");
/** Whether a task with this profile gets its own managed browser endpoint. */
export const usesPhi = (profile: AgentToolProfile | undefined) => profile === "phi";
/** The profile a role runs with when a task narrows it to read-only: it loses writing, not Phi. */
export const readOnlyToolProfile = (profile: AgentToolProfile): AgentToolProfile =>
  profile === "implementation" ? "source-reader" : profile;
export const MODEL_NOTE_MAX_LENGTH = 280;
export const ModelBinding = Schema.Struct({
  driverKind: ProviderDriverKind,
  model: TrimmedNonEmptyString,
  /**
   * Retired: every entry is the model alone, run on any account Model routing gives it. Saved
   * policies still carry it, and older servers read it.
   */
  anyAccount: Schema.optional(Schema.Boolean),
  /** Retired model pool id, ignored like `anyAccount`. */
  poolId: Schema.optional(TrimmedNonEmptyString),
  /** The select option carrying effort; absent for a model that has no effort setting. */
  effortOption: Schema.optional(TrimmedNonEmptyString),
  /** Select options every task on this model carries beside effort, e.g. `serviceTier: "fast"`. */
  options: Schema.optional(Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString)),
  /** What the model is good at, which a delegating agent reads to choose it for a task. */
  note: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(MODEL_NOTE_MAX_LENGTH))),
  defaultStance: Schema.optional(StoredDelegationStance),
  /** Never chosen off a list: an `offPolicyReason` cannot select it, so it runs only where listed. */
  listedOnly: Schema.optional(Schema.Boolean),
});
export type AgentModelBinding = typeof ModelBinding.Type;

/** Whether the policy keeps a model to the lists that name it, refusing it as an off-list fallback. */
export const isListedOnlyModel = (
  manifest: {
    readonly models: Readonly<
      Record<string, { readonly model: string; readonly listedOnly?: boolean | undefined }>
    >;
  },
  model: string,
) =>
  Object.values(manifest.models).some(
    (binding) => binding.listedOnly === true && binding.model === model,
  );

const MAKER_FAMILIES: ReadonlyArray<readonly [string, string]> = [
  ["claude", "anthropic"],
  ["gpt", "openai"],
  ["codex", "openai"],
  ["gemini", "google"],
  ["gemma", "google"],
  ["deepseek", "deepseek"],
  ["kimi", "moonshot"],
  ["grok", "xai"],
  ["qwen", "alibaba"],
  ["llama", "meta"],
  ["mistral", "mistral"],
  ["glm", "zhipu"],
];
/** Gateway slugs such as `openrouter/openai/o3` name the vendor in the segment before the model. */
const VENDOR_MAKERS: Readonly<Record<string, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  "x-ai": "xai",
  xai: "xai",
  moonshotai: "moonshot",
  deepseek: "deepseek",
  "meta-llama": "meta",
  mistralai: "mistral",
  qwen: "alibaba",
  "z-ai": "zhipu",
};
const DRIVER_MAKERS: Readonly<Record<string, string>> = {
  codex: "openai",
  claudeAgent: "anthropic",
  grok: "xai",
};

/**
 * Who made a model, whichever connection serves it: gateways such as OpenCode, Pi or
 * OpenRouter name it by slug, so the slug's family decides before the driver does.
 */
export function modelMaker(binding: { readonly driverKind: string; readonly model: string }) {
  const segments = binding.model.toLowerCase().split("/");
  const name = segments.at(-1)!;
  return (
    MAKER_FAMILIES.find(([family]) => name.startsWith(family))?.[1] ??
    VENDOR_MAKERS[segments.at(-2) ?? ""] ??
    DRIVER_MAKERS[binding.driverKind] ??
    name.split(/[-.:]/)[0]!
  );
}

/** A model a role may use and an optional effort override; absent effort uses the model's default. */
export const AgentListEntry = Schema.Struct({
  model: Alias,
  effort: Schema.optional(TrimmedNonEmptyString),
});
export type AgentListEntry = typeof AgentListEntry.Type;

/**
 * A role pool populated from the user's favourite models minus `exclude`, with optional per-model
 * effort `overrides`. Any favourite without an override runs at the model's default effort.
 */
export const AgentFavoriteList = Schema.Struct({
  source: Schema.Literal("favorites"),
  exclude: Schema.optional(Aliases),
  overrides: Schema.optional(Schema.Array(AgentListEntry)),
});
export type AgentFavoriteList = typeof AgentFavoriteList.Type;

export const AgentModelList = Schema.Union([
  Schema.Array(AgentListEntry).check(Schema.isMinLength(1)),
  AgentFavoriteList,
]);
export type AgentModelList = typeof AgentModelList.Type;

/** Whether a role's list draws from the user's favourite models rather than a fixed custom list. */
export const isFavoriteModelList = (list: AgentModelList | undefined): list is AgentFavoriteList =>
  list !== undefined && typeof list === "object" && "source" in list && list.source === "favorites";
const roleFields = {
  guidance: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  /** The model pool this role uses; roles naming the same list share it. */
  list: Alias,
  brief: BriefPath,
  sourceAccess: SourceAccess,
  toolProfile: AgentToolProfile,
  taskClasses: Schema.Array(AgentTaskClass).check(Schema.isMinLength(1)),
  /** The model alias an asking agent runs, mapped to the model it starts with instead. */
  callers: Schema.optional(Schema.Record(Alias, Alias)),
  /** Reviewer roles: prefer a provider other than the author's. */
  preferOtherAuthorProvider: Schema.optional(Schema.Boolean),
  /**
   * The role's tasks may run bounded browser tasks when their project allows agent browsing.
   * Orthogonal to source access and tool profile; absent keeps the role without them.
   */
  browserTasks: Schema.optional(Schema.Boolean),
};
/** Tool calls a reviewer task makes, with its turn running, before T3 asks it to report. */
export const REVIEWER_WRAP_UP_TOOL_CALLS = 60;
const RolePolicy = Schema.Struct({
  ...roleFields,
  /**
   * A Spec list marks the shape before one reviewer list; such a policy decodes through
   * `mergeReviewerLists`, so the current shape refuses the key rather than drop its models.
   */
  specList: Schema.optionalKey(Schema.Never),
  /** Reviewer only: overrides `REVIEWER_WRAP_UP_TOOL_CALLS`. */
  wrapUpAfterToolCalls: Schema.optional(PositiveInt),
});
/** A role before one reviewer list: the reviewer had a Spec list. */
const SplitRolePolicy = Schema.Struct({
  ...roleFields,
  /** Reviewer only: the Spec-review pool, merged into the reviewer's one list on decode. */
  specList: Schema.optional(Alias),
});
/** A saved role may still name the retired Phi-driving writer profile; it reads as a writer. */
const asWriter = <Saved extends object>(saved: Saved) => ({
  ...saved,
  toolProfile: "implementation" as const,
  browserTasks: true,
});
const StoredCurrentRolePolicy = Schema.Union([
  RolePolicy,
  Schema.Struct({ ...RolePolicy.fields, toolProfile: RetiredWriterProfile }).pipe(
    Schema.decodeTo(RolePolicy, {
      decode: SchemaGetter.transform(asWriter),
      encode: SchemaGetter.forbidden(() => "implementation-phi is never written."),
    }),
  ),
]);
const StoredRolePolicy = Schema.Union([
  SplitRolePolicy,
  Schema.Struct({ ...SplitRolePolicy.fields, toolProfile: RetiredWriterProfile }).pipe(
    Schema.decodeTo(SplitRolePolicy, {
      decode: SchemaGetter.transform(asWriter),
      encode: SchemaGetter.forbidden(() => "implementation-phi is never written."),
    }),
  ),
]);

/**
 * One entry per role. `scout` and `lead` were added after policies and task snapshots were
 * saved, so a policy may leave them out; such a role is then unavailable. `ui-verifier` and
 * `researcher` are retired: saved policies and snapshots still carry them, and a save drops them.
 */
const rolesRecord = <S extends Schema.Top>(entry: S) =>
  Schema.Struct({
    implementer: entry,
    browser: entry,
    "ui-verifier": Schema.optionalKey(entry),
    advisor: entry,
    reviewer: entry,
    researcher: Schema.optionalKey(entry),
    scout: Schema.optionalKey(entry),
    lead: Schema.optionalKey(entry),
  });
/** The roles record from before `implementer`: the three retired writing roles in its place. */
const writerRolesRecord = <S extends Schema.Top>(entry: S) => {
  const { implementer: _implementer, ...roles } = rolesRecord(entry).fields;
  return Schema.Struct({
    ...roles,
    "chore-worker": entry,
    "implementation-worker": entry,
    "ui-worker": entry,
  });
};

const legacyManifestFields = {
  version: Schema.Literal(2),
  revision: TrimmedNonEmptyString,
  models: Schema.Record(Alias, ModelBinding),
  lists: Schema.Record(Alias, Schema.Array(AgentListEntry).check(Schema.isMinLength(1))),
  hiddenTools: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
};
const manifestFields = {
  version: Schema.Literal(2),
  revision: TrimmedNonEmptyString,
  models: Schema.Record(Alias, ModelBinding),
  /** Eligible model pools; ordinary multi-model delegation requires a caller choice. */
  lists: Schema.Record(Alias, AgentModelList),
  /**
   * Tools no agent thread sees or may call: a tool's bare name, or a pattern where `*` matches
   * any run of characters. The owner keeps it in `roles/policy.json`; absent hides nothing.
   */
  hiddenTools: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
};
/** Whether an owner's hidden-tool patterns cover a tool; `*` matches any run of characters. */
export const hidesTool = (patterns: ReadonlyArray<string>, name: string): boolean =>
  patterns.some((pattern) =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
        .join(".*")}$`,
    ).test(name),
  );
const StoredManifest = Schema.Struct({
  ...manifestFields,
  roles: rolesRecord(StoredCurrentRolePolicy),
});
/**
 * `scout` took over the retired `researcher`'s web research, so a scout saved with the
 * source-only profile it had before reads with `web-research`.
 */
const withWebScout = <M extends typeof StoredManifest.Type>(manifest: M): M =>
  manifest.roles.scout?.toolProfile === "source-reader"
    ? {
        ...manifest,
        roles: {
          ...manifest.roles,
          scout: { ...manifest.roles.scout, toolProfile: "web-research" },
        },
      }
    : manifest;
const Manifest = StoredManifest.pipe(
  Schema.decodeTo(Schema.toType(StoredManifest), {
    decode: SchemaGetter.transform(withWebScout),
    encode: SchemaGetter.transform((manifest) => manifest),
  }),
);
const SplitListManifest = Schema.Struct({
  ...legacyManifestFields,
  roles: rolesRecord(StoredRolePolicy),
});
const WriterManifest = Schema.Struct({
  ...legacyManifestFields,
  roles: writerRolesRecord(StoredRolePolicy),
});
type AnyRolePolicy = typeof RolePolicy.Type | typeof SplitRolePolicy.Type;

/**
 * Structural authority is fixed; model identities and order belong to the versioned policy.
 * `split` checks the shape before one reviewer list, which older stages still decode.
 */
function validManifest(
  manifest: {
    readonly models: typeof Manifest.Type.models;
    readonly lists: typeof Manifest.Type.lists;
    readonly roles: { readonly [name: string]: AnyRolePolicy | undefined } & {
      readonly [name in Exclude<AgentRole, "implementer">]?: AnyRolePolicy | undefined;
    };
  },
  split = false,
): boolean {
  const { lists, models, roles } = manifest;
  // Omitting effort uses the model's default; a stale effort on a model without one is refused.
  const validEffort = (entry: { readonly model: string; readonly effort?: string | undefined }) =>
    entry.effort === undefined || models[entry.model]?.effortOption !== undefined;
  for (const list of Object.values(lists)) {
    if (isFavoriteModelList(list)) {
      const excluded = list.exclude ?? [];
      if (excluded.some((alias) => models[alias] === undefined)) return false;
      const overrides = list.overrides ?? [];
      const overrideAliases = overrides.map((entry) => entry.model);
      if (new Set(overrideAliases).size !== overrideAliases.length) return false;
      if (overrideAliases.some((alias) => models[alias] === undefined)) return false;
      if (overrideAliases.some((alias) => excluded.includes(alias))) return false;
      if (overrides.some((entry) => entry.effort === undefined || !validEffort(entry)))
        return false;
      continue;
    }
    const aliases = list.map((entry) => entry.model);
    if (new Set(aliases).size !== aliases.length) return false;
    if (aliases.some((alias) => models[alias] === undefined)) return false;
    if (!list.every(validEffort)) return false;
  }
  for (const [name, role] of Object.entries(roles)) {
    if (role === undefined) continue;
    if (role.toolProfile === "web-research" && role.sourceAccess !== "read-only") return false;
    const roleList = lists[role.list];
    if (roleList === undefined || role.brief !== `roles/${name}.md`) return false;
    if (split) {
      const specList = "specList" in role ? role.specList : undefined;
      if ((name === "reviewer") !== (specList !== undefined)) return false;
      if (specList !== undefined && lists[specList] === undefined) return false;
    }
    if (
      "wrapUpAfterToolCalls" in role &&
      role.wrapUpAfterToolCalls !== undefined &&
      name !== "reviewer"
    )
      return false;
    const allowsTarget = (first: string) =>
      isFavoriteModelList(roleList)
        ? models[first] !== undefined && !(roleList.exclude ?? []).includes(first)
        : roleList.some((entry) => entry.model === first);
    for (const [caller, first] of Object.entries(role.callers ?? {}))
      if (models[caller] === undefined || !allowsTarget(first)) return false;
    if (role.preferOtherAuthorProvider !== undefined && !isReviewerRole(name as AgentRole))
      return false;
    if (
      role.browserTasks === true &&
      !BOUNDED_BROWSER_ROLES.has(name as AgentRole) &&
      !isRetiredWriterRole(name)
    )
      return false;
    // Every writing role, current or retired, writes with the implementation tools.
    if (
      (name === "implementer" || isRetiredWriterRole(name)) &&
      role.toolProfile !== "implementation"
    )
      return false;
  }
  const readOnly = (role: AnyRolePolicy | undefined, toolProfile: string) =>
    role?.sourceAccess === "read-only" && role.toolProfile === toolProfile;
  return (
    (roles.researcher === undefined || readOnly(roles.researcher, "web-research")) &&
    (roles.scout === undefined || readOnly(roles.scout, "web-research")) &&
    (roles.lead === undefined ||
      (roles.lead.sourceAccess === "scoped-write" &&
        roles.lead.toolProfile === "implementation")) &&
    readOnly(roles.browser, "phi") &&
    (roles["ui-verifier"] === undefined || readOnly(roles["ui-verifier"], "phi")) &&
    [roles.reviewer, roles.advisor].every((role) => readOnly(role, "source-reader"))
  );
}
const validSplitManifest = (manifest: Parameters<typeof validManifest>[0]) =>
  validManifest(manifest, true);
const CurrentManifest = Manifest.check(Schema.makeFilter((manifest) => validManifest(manifest)));
const CurrentSplitManifest = SplitListManifest.check(Schema.makeFilter(validSplitManifest));
const CurrentWriterManifest = WriterManifest.check(Schema.makeFilter(validSplitManifest));
/**
 * What a policy save may set: the current form only, without the retired `ui-verifier` and
 * `researcher` roles
 * or `implementation-phi` profile. A saved role it leaves out is dropped from the file.
 */
const {
  "ui-verifier": _retired,
  researcher: _researcher,
  ...editableRoles
} = rolesRecord(RolePolicy).fields;
export const AgentPolicyManifestEdit = Schema.Struct({
  ...manifestFields,
  roles: Schema.Struct(editableRoles),
}).check(Schema.makeFilter((manifest) => validManifest(manifest)));

/**
 * Version 1 kept fixed pools, per-class restrictions and per-role effort. Saved task
 * snapshots and an unconverted `roles/policy.json` still carry it; it decodes to the
 * same treatment as one list per role, and is never written.
 */
const LegacyRole = Schema.Literals([
  "chore-worker",
  "implementation-worker",
  "ui-worker",
  "browser",
  "ui-verifier",
  "advisor",
  "reviewer",
]);
const LegacyPool = Schema.Literals(["fast", "workhorse", "ui", "advisor"]);
const LegacyManifest = Schema.Struct({
  version: Schema.Literal(1),
  revision: TrimmedNonEmptyString,
  models: Schema.Record(Alias, ModelBinding),
  pools: Schema.Record(
    LegacyPool,
    Schema.Struct({
      allow: Aliases,
      prefer: Aliases,
      crossProvider: Schema.optional(Schema.Boolean),
    }),
  ),
  roles: Schema.Record(
    LegacyRole,
    Schema.Struct({
      pool: LegacyPool,
      brief: BriefPath,
      sourceAccess: SourceAccess,
      toolProfile: Schema.Union([AgentToolProfile, RetiredWriterProfile]),
      taskClasses: Schema.Array(AgentTaskClass),
      restrictions: Schema.Struct({
        "non-ui": Schema.optional(Aliases),
        ui: Schema.optional(Aliases),
        mixed: Schema.optional(Aliases),
      }),
      effort: Schema.Record(
        Alias,
        Schema.Struct({
          default: TrimmedNonEmptyString,
          demanding: Schema.optional(TrimmedNonEmptyString),
        }),
      ),
    }),
  ),
  reviewer: Schema.optional(
    Schema.Struct({ prefer: Aliases, requireDifferentProvider: Schema.Boolean }),
  ),
});
const upgradeManifest = (legacy: typeof LegacyManifest.Type): typeof WriterManifest.Encoded => {
  const lists: Record<string, Array<AgentListEntry>> = {};
  const roles: Record<string, typeof StoredRolePolicy.Encoded> = {};
  for (const [legacyName, role] of Object.entries(legacy.roles)) {
    const pool = legacy.pools[role.pool];
    const prefer =
      legacyName === "reviewer" ? (legacy.reviewer?.prefer ?? pool.prefer) : pool.prefer;
    const restricted = role.taskClasses.every((kind) => role.restrictions[kind] !== undefined)
      ? new Set(role.taskClasses.flatMap((kind) => role.restrictions[kind] ?? []))
      : undefined;
    const order = [...prefer, ...pool.allow.filter((alias) => !prefer.includes(alias))].filter(
      (alias) =>
        pool.allow.includes(alias) && role.effort[alias] && restricted?.has(alias) !== false,
    );
    const name = legacyName as AgentRole;
    lists[name] = order.map((model) => ({ model, effort: role.effort[model]!.default }));
    roles[name] = {
      list: name,
      ...(name === "reviewer" ? { specList: name } : {}),
      brief: `roles/${name}.md`,
      sourceAccess: role.sourceAccess,
      toolProfile: role.toolProfile,
      taskClasses: role.taskClasses,
      ...(isReviewerRole(name)
        ? { preferOtherAuthorProvider: legacy.reviewer?.requireDifferentProvider ?? false }
        : {}),
    };
  }
  return {
    version: 2,
    revision: legacy.revision,
    models: legacy.models,
    lists,
    roles: roles as (typeof WriterManifest.Encoded)["roles"],
  };
};
const SplitManifest = Schema.Struct({
  ...WriterManifest.fields,
  roles: Schema.Struct({
    ...writerRolesRecord(StoredRolePolicy).fields,
    reviewer: Schema.optionalKey(StoredRolePolicy),
    "ticket-reviewer": StoredRolePolicy,
    "spec-reviewer": StoredRolePolicy,
  }),
});
const mergeReviewers = (split: typeof SplitManifest.Type): typeof WriterManifest.Encoded => {
  const {
    "ticket-reviewer": change,
    "spec-reviewer": spec,
    reviewer: _reviewer,
    ...roles
  } = split.roles;
  return {
    ...split,
    roles: {
      ...roles,
      reviewer: {
        ...change,
        specList: spec.list,
        brief: "roles/reviewer.md",
        preferOtherAuthorProvider:
          change.preferOtherAuthorProvider === true || spec.preferOtherAuthorProvider === true,
      },
    },
  };
};
/**
 * `implementer` takes the retired `implementation-worker` entry, its list included, and every task
 * class. Its brief path is the new one; the loader reads the old brief while the new is missing.
 */
const mergeWriters = (
  writer: typeof CurrentWriterManifest.Type,
): typeof SplitListManifest.Encoded => {
  const {
    "chore-worker": chore,
    "implementation-worker": implementation,
    "ui-worker": ui,
    ...roles
  } = writer.roles;
  const { browserTasks: _browserTasks, ...implementer } = implementation;
  return {
    ...writer,
    roles: {
      ...roles,
      implementer: {
        ...implementer,
        brief: "roles/implementer.md",
        taskClasses: ["non-ui", "ui", "mixed"],
        ...([chore, implementation, ui].some((role) => role.browserTasks === true)
          ? { browserTasks: true }
          : {}),
      },
    },
  };
};
const PreImplementerManifest = Schema.Union([
  CurrentWriterManifest,
  SplitManifest.check(
    Schema.makeFilter((split) => {
      const {
        "ticket-reviewer": change,
        "spec-reviewer": spec,
        reviewer: _reviewer,
        ...roles
      } = split.roles;
      return (
        [
          ["ticket-reviewer", change],
          ["spec-reviewer", spec],
        ] as const
      ).every(([name, role]) => {
        return (
          role.brief === `roles/${name}.md` &&
          validSplitManifest({
            ...split,
            roles: {
              ...roles,
              reviewer: { ...role, specList: role.list, brief: "roles/reviewer.md" },
            },
          })
        );
      });
    }),
  ).pipe(
    Schema.decodeTo(CurrentWriterManifest, {
      decode: SchemaGetter.transform(mergeReviewers),
      encode: SchemaGetter.forbidden(() => "Split reviewer policies are never written."),
    }),
  ),
  LegacyManifest.pipe(
    Schema.decodeTo(CurrentWriterManifest, {
      decode: SchemaGetter.transform(upgradeManifest),
      encode: SchemaGetter.forbidden(() => "Version 1 policies are never written."),
    }),
  ),
]);
const SpecListManifest = Schema.Union([
  CurrentSplitManifest,
  PreImplementerManifest.pipe(
    Schema.decodeTo(CurrentSplitManifest, {
      decode: SchemaGetter.transform(mergeWriters),
      encode: SchemaGetter.forbidden(
        () => "Policies with the retired writing roles are never written.",
      ),
    }),
  ),
]);
/**
 * The reviewer's change and Spec lists become one list: the Spec list's models in order, then
 * the change list's others, each at the Spec list's effort where both had it. A reviewer whose
 * lists differed gets a list of its own, so another role sharing either keeps it unchanged.
 */
const mergeReviewerLists = (policy: typeof CurrentSplitManifest.Type): typeof Manifest.Encoded => {
  const { reviewer, ...splitRoles } = policy.roles;
  // Only the reviewer may carry a Spec list, so other roles lose nothing.
  const roles = Object.fromEntries(
    Object.entries(splitRoles).map(([name, role]) => {
      const { specList: _specList, ...kept } = role!;
      return [name, kept];
    }),
  ) as Omit<(typeof Manifest.Encoded)["roles"], "reviewer">;
  const { specList = reviewer.list, ...rest } = reviewer;
  const spec = policy.lists[specList]!;
  if (specList === reviewer.list) return { ...policy, roles: { ...roles, reviewer: rest } };
  const usedByOthers = new Set(Object.values(roles).flatMap((role) => (role ? [role.list] : [])));
  const lists: Record<string, ReadonlyArray<AgentListEntry>> = Object.fromEntries(
    Object.entries(policy.lists).filter(
      ([name]) => usedByOthers.has(name) || (name !== specList && name !== reviewer.list),
    ),
  );
  let name = "reviewer";
  for (let suffix = 2; usedByOthers.has(name); suffix += 1) name = `reviewer-${suffix}`;
  lists[name] = [
    ...spec,
    ...policy.lists[reviewer.list]!.filter(
      (entry) => !spec.some((candidate) => candidate.model === entry.model),
    ),
  ];
  return {
    ...policy,
    lists,
    roles: { ...roles, reviewer: { ...rest, list: name } },
  };
};
export const AgentPolicyManifest = Schema.Union([
  CurrentManifest,
  SpecListManifest.pipe(
    Schema.decodeTo(CurrentManifest, {
      decode: SchemaGetter.transform(mergeReviewerLists),
      encode: SchemaGetter.forbidden(() => "Policies with a reviewer Spec list are never written."),
    }),
  ),
]);
export type AgentPolicyManifest = typeof AgentPolicyManifest.Type;
/**
 * A model's note: one per model, whichever account serves it. Aliases binding the same model
 * share it; Settings writes it to each, and a hand edit that differs reads as the first.
 */
export const modelNote = (manifest: AgentPolicyManifest, model: string) =>
  Object.values(manifest.models).find((binding) => binding.model === model && binding.note)?.note;
export const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Brief = Schema.Struct({
  hash: Sha256,
  // Keep the exact bytes represented by the brief hash, including trailing newlines.
  text: Schema.String.check(Schema.makeFilter((text) => text.trim().length > 0)),
});
/**
 * A snapshot taken before `implementer` keeps its retired writers' briefs beside the one
 * `implementer` takes, so a task bound under any of them still matches its brief hash.
 */
const retiredWriterBriefs = {
  "chore-worker": Schema.optionalKey(Brief),
  "implementation-worker": Schema.optionalKey(Brief),
  "ui-worker": Schema.optionalKey(Brief),
};
const Snapshot = Schema.Struct({
  hash: Sha256,
  sourceRevision: TrimmedNonEmptyString,
  manifest: AgentPolicyManifest,
  briefs: Schema.Struct({ ...rolesRecord(Brief).fields, ...retiredWriterBriefs }),
});
const { reviewer: _reviewer, ...writerBriefs } = writerRolesRecord(Brief).fields;
export const AgentPolicySnapshot = Schema.Union([
  Snapshot,
  Schema.Struct({
    ...Snapshot.fields,
    briefs: Schema.Struct({
      ...writerBriefs,
      reviewer: Schema.optionalKey(Brief),
      "ticket-reviewer": Schema.optionalKey(Brief),
      "spec-reviewer": Schema.optionalKey(Brief),
    }).check(
      Schema.makeFilter(
        (briefs) => briefs["spec-reviewer"] !== undefined || briefs.reviewer !== undefined,
      ),
    ),
  }).pipe(
    Schema.decodeTo(Snapshot, {
      decode: SchemaGetter.transform(
        ({
          briefs: { "ticket-reviewer": _change, "spec-reviewer": spec, reviewer, ...briefs },
          ...snapshot
        }) => ({
          ...snapshot,
          briefs: {
            ...briefs,
            implementer: briefs["implementation-worker"],
            reviewer: (spec ?? reviewer)!,
          },
        }),
      ),
      encode: SchemaGetter.forbidden(() => "Snapshots with retired role names are never written."),
    }),
  ),
]);
export type AgentPolicySnapshot = typeof AgentPolicySnapshot.Type;

/**
 * `lead` runs in the caller's own workspace. `isolated` runs a simultaneous helper in a
 * separate registered workspace of the same repository, allocated outside T3 (SlipJay).
 */
export const AgentWorkspaceAssignment = Schema.Literals(["lead", "isolated"]);
export type AgentWorkspaceAssignment = typeof AgentWorkspaceAssignment.Type;

/**
 * What a reviewer judges: a candidate change or a Spec's integrated outcome.
 */
export const AgentReviewScope = Schema.Literals(["change", "spec"]);
export type AgentReviewScope = typeof AgentReviewScope.Type;
export const AgentReviewRequest = Schema.Struct({
  scope: AgentReviewScope,
  /** The candidate is the task's pinned `sourceRevision`; this is what it is compared with. */
  baseRevision: TrimmedNonEmptyString,
  /** Commits or landings attributed to the reviewed work; interleaved unrelated ones are excluded. */
  includedChanges: Schema.Array(TrimmedNonEmptyString),
  /** The Spec judged, such as `owner/repo#12`, and the body revision read. Required for Spec scope. */
  specRef: Schema.optional(TrimmedNonEmptyString),
  specRevision: Schema.optional(TrimmedNonEmptyString),
  /** `partial` declares that the included changes do not cover the whole Spec or landing. */
  coverage: Schema.Literals(["complete", "partial"]),
  /**
   * A delta review of material changes since an earlier report of the same scope, whose
   * `sourceRevision` is then this review's `baseRevision`. With `baseRevision` the earlier
   * report's own base, it instead records that report's change again against another base or
   * source (its published commit after landing): T3 refuses unless both diffs read the same apart from hunk positions.
   */
  priorReview: Schema.optional(
    Schema.Struct({
      workId: TrimmedNonEmptyString,
      sourceRevision: TrimmedNonEmptyString,
      baseRevision: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type AgentReviewRequest = typeof AgentReviewRequest.Type;

export const AgentExecutionRequirement = Schema.Literals([
  "sandbox-required",
  "trusted-host-allowed",
]);
export type AgentExecutionRequirement = typeof AgentExecutionRequirement.Type;
export const AgentExecutionBoundary = Schema.Literals([
  "read-only",
  "workspace-sandbox",
  "trusted-host-access",
]);
export type AgentExecutionBoundary = typeof AgentExecutionBoundary.Type;
/** A reader only reads; every writer runs on the host unless its request requires a sandbox. */
export function managedExecution(input: {
  readonly readOnly: boolean;
  readonly requested?: AgentExecutionRequirement | undefined;
}): {
  readonly executionRequirement: AgentExecutionRequirement;
  readonly executionBoundary: AgentExecutionBoundary;
} {
  if (input.readOnly)
    return { executionRequirement: "sandbox-required", executionBoundary: "read-only" };
  return input.requested === "sandbox-required"
    ? { executionRequirement: "sandbox-required", executionBoundary: "workspace-sandbox" }
    : { executionRequirement: "trusted-host-allowed", executionBoundary: "trusted-host-access" };
}

/** A coherent work identity survives new launch attempts and transport retries. */
export const AgentTaskBrowser = Schema.Struct({
  backend: BrowserBackend,
  phiLane: Schema.optional(PhiBrowserLane),
  persona: Schema.optional(TrimmedNonEmptyString),
});
export type AgentTaskBrowser = typeof AgentTaskBrowser.Type;

const agentTaskRequestFields = {
  stance: Schema.optional(StoredDelegationStance),
  browser: Schema.optional(AgentTaskBrowser),
  executionRequirement: Schema.optional(AgentExecutionRequirement),
  workUnitId: Schema.optional(TrimmedNonEmptyString),
  role: AgentRole,
  taskClass: AgentTaskClass,
  workId: TrimmedNonEmptyString,
  attemptId: TrimmedNonEmptyString,
  workspacePath: TrimmedNonEmptyString,
  /**
   * The registered project whose repository holds `workspacePath`. Absent means the caller's
   * own project when the path is in its repository, otherwise the one registered project whose
   * repository holds it; needed only when several projects share that repository.
   */
  projectId: Schema.optional(ProjectId),
  /** Absent means `lead`; records from before isolated workspaces are all lead-bound. */
  workspaceAssignment: Schema.optional(AgentWorkspaceAssignment),
  sourceRevision: Schema.optional(TrimmedNonEmptyString),
  /** Required for reviewer roles; absent on records from before typed review scope. */
  review: Schema.optional(AgentReviewRequest),
  readOnly: Schema.optional(Schema.Boolean),
  authorModel: Schema.optional(TrimmedNonEmptyString),
};
const SplitReviewerRole = Schema.Literals(["ticket-reviewer", "spec-reviewer"]);
/** Role names that were retired by merging: each still reads, as the role that replaced it. */
const RetiredRole = Schema.Union([
  SplitReviewerRole,
  RetiredWriterRole,
  Schema.Literal("researcher"),
]);
const currentRole = (role: AgentRole | typeof RetiredRole.Type): AgentRole =>
  role === "ticket-reviewer" || role === "spec-reviewer"
    ? "reviewer"
    : role === "researcher"
      ? "scout"
      : isRetiredWriterRole(role)
        ? "implementer"
        : role;
// Persisted tasks under a retired name keep their task class and review scope.
const withCurrentRole = <R extends { readonly role: typeof RetiredRole.Type }>(record: R) => ({
  ...record,
  role: currentRole(record.role),
});
/** A role saved outside a task record, such as on a schedule; retired names read as current. */
export const StoredAgentRole = Schema.Union([AgentRole, RetiredRole]).pipe(
  Schema.decodeTo(AgentRole, {
    decode: SchemaGetter.transform(currentRole),
    encode: SchemaGetter.transform((role) => role),
  }),
);
const offPolicyReasonField = {
  offPolicyReason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
};
const CurrentAgentTaskRequest = Schema.Struct({
  ...agentTaskRequestFields,
  ...offPolicyReasonField,
});
export const AgentTaskRequest = Schema.Union([
  CurrentAgentTaskRequest,
  Schema.Struct({ ...agentTaskRequestFields, ...offPolicyReasonField, role: RetiredRole }).pipe(
    Schema.decodeTo(CurrentAgentTaskRequest, {
      decode: SchemaGetter.transform(withCurrentRole),
      encode: SchemaGetter.forbidden(() => "Retired role names are never written."),
    }),
  ),
]);
export type AgentTaskRequest = typeof AgentTaskRequest.Type;
/** What a caller sends: omitting `workspacePath` means its own workspace in the task's project. */
const agentTaskCallerFields = {
  ...agentTaskRequestFields,
  ...offPolicyReasonField,
  workspacePath: Schema.optional(TrimmedNonEmptyString),
};
const CurrentAgentTaskCallerRequest = Schema.Struct(agentTaskCallerFields);
export const AgentTaskCallerRequest = Schema.Union([
  CurrentAgentTaskCallerRequest,
  Schema.Struct({ ...agentTaskCallerFields, role: RetiredRole }).pipe(
    Schema.decodeTo(CurrentAgentTaskCallerRequest, {
      decode: SchemaGetter.transform(withCurrentRole),
      encode: SchemaGetter.forbidden(() => "Retired role names are never written."),
    }),
  ),
]);
export type AgentTaskCallerRequest = typeof AgentTaskCallerRequest.Type;

/**
 * A managed role a linked environment asks this one to run. Caller paths, workspaces, projects,
 * work units and revisions never cross the link; this environment resolves the role under its own
 * policy, and refuses an off-list `selection.model` unless `offPolicyReason` is set.
 */
export const AgentTaskLinkedRequest = Schema.Struct({
  stance: agentTaskRequestFields.stance,
  browser: agentTaskRequestFields.browser,
  executionRequirement: agentTaskRequestFields.executionRequirement,
  // A linked environment from before T3-563 may still name a retired writer.
  role: StoredAgentRole,
  taskClass: AgentTaskClass,
  workId: TrimmedNonEmptyString,
  attemptId: TrimmedNonEmptyString,
  readOnly: agentTaskRequestFields.readOnly,
  authorModel: agentTaskRequestFields.authorModel,
  ...offPolicyReasonField,
  selection: Schema.optional(
    Schema.Struct({
      instanceId: Schema.optional(ProviderInstanceId),
      model: Schema.optional(TrimmedNonEmptyString),
      options: Schema.optional(ProviderOptionSelections),
    }),
  ),
});
export type AgentTaskLinkedRequest = typeof AgentTaskLinkedRequest.Type;

/**
 * The roles `delegate_task` offers. `implementer` with a `forgeItem` hands over a whole Spec,
 * so `lead` is not offered; it, `ui-verifier` and the retired names still decode.
 */
const OFFERED_AGENT_ROLES = [
  "implementer",
  "browser",
  "advisor",
  "reviewer",
  "scout",
] as const satisfies ReadonlyArray<AgentRole>;
const isAgentRoleName = Schema.is(Schema.Union([AgentRole, RetiredRole]));
export const AgentTaskWireRequest = Schema.Struct({
  ...agentTaskCallerFields,
  stance: Schema.optional(DelegationStance),
  role: Schema.String.check(
    Schema.makeFilter(isAgentRoleName, {
      expected: "an agent role",
      toJsonSchema: () => ({ enum: [...OFFERED_AGENT_ROLES] }),
    }),
  ),
});
export type AgentTaskWireRequest = typeof AgentTaskWireRequest.Type;

const agentTaskBindingFields = {
  ...agentTaskRequestFields,
  ...offPolicyReasonField,
  executionBoundary: Schema.optional(AgentExecutionBoundary),
  requestFingerprint: Sha256,
  policyHash: Sha256,
  policyRevision: TrimmedNonEmptyString,
  briefHash: Sha256,
  sourceAccess: Schema.Literals(["read-only", "scoped-write"]),
  toolProfile: AgentToolProfile,
  requested: ModelSelection,
  assigned: Schema.NullOr(ModelSelection),
  effective: ModelSelection,
  /**
   * Recorded from the role policy when the task was bound, never from the request, so a
   * caller cannot grant it. Absent on tasks bound before the capability existed.
   */
  browserTasks: Schema.optional(Schema.Literal(true)),
  externalOwner: Schema.optional(
    Schema.Struct({
      environmentId: EnvironmentId,
      clientSessionId: TrimmedNonEmptyString,
      externalSessionKey: Sha256,
      projectId: ProjectId,
      ceiling: RuntimeMode,
    }),
  ),
};
const CurrentAgentTaskBinding = Schema.Struct(agentTaskBindingFields);
/**
 * A UI worker bound while its profile drove Phi resumes with the same source access, bounded
 * browser tasks and no Phi: `implementation-phi` reads back as `implementation`, a read-only
 * one's `phi` as `source-reader`, and its Phi selection is dropped.
 */
const StoredAgentTaskBinding = Schema.toEncoded(
  Schema.Struct({
    ...agentTaskBindingFields,
    role: Schema.Union([AgentRole, RetiredRole]),
    toolProfile: Schema.Union([AgentToolProfile, RetiredWriterProfile]),
  }),
).pipe(
  Schema.decodeTo(CurrentAgentTaskBinding, {
    decode: SchemaGetter.transform(({ toolProfile, role, ...binding }) => {
      if (role === "ui-worker") {
        const { browser: _phi, ...uiWorker } = binding;
        const implementer = { ...uiWorker, role: "implementer" as const };
        if (toolProfile === "implementation-phi")
          return {
            ...implementer,
            toolProfile: "implementation" as const,
            browserTasks: true as const,
          };
        if (toolProfile === "phi")
          return {
            ...implementer,
            toolProfile: "source-reader" as const,
            browserTasks: true as const,
          };
        return { ...implementer, toolProfile };
      }
      const current = { ...binding, role: currentRole(role) };
      if (toolProfile === "implementation-phi")
        return { ...current, toolProfile: "implementation" as const, browserTasks: true as const };
      return { ...current, toolProfile };
    }),
    encode: SchemaGetter.transform((binding) => binding),
  }),
);
export const AgentTaskBinding = StoredAgentTaskBinding;

export type AgentTaskBinding = typeof AgentTaskBinding.Type;

export const AgentSessionAttachInput = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspacePath: TrimmedNonEmptyString,
  externalSessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type AgentSessionAttachInput = typeof AgentSessionAttachInput.Type;
export const AgentExternalSession = Schema.Struct({
  ...AgentSessionAttachInput.fields,
  key: Sha256,
  clientSessionId: TrimmedNonEmptyString,
  ceiling: RuntimeMode,
});
export type AgentExternalSession = typeof AgentExternalSession.Type;

export const AgentRolesInput = Schema.Struct({
  role: Schema.optional(AgentRole).annotate({
    description:
      "Return only this preset, including its child instructions. Omit for the concise catalogue.",
  }),
  browser: Schema.optional(AgentTaskBrowser),
  executionRequirement: Schema.optional(AgentExecutionRequirement),
  runtimeMode: Schema.optional(RuntimeMode),
  externalSessionKey: Schema.optional(Sha256),
  taskClass: AgentTaskClass,
  readOnly: Schema.optional(Schema.Boolean),
  sourceRevision: Schema.optional(TrimmedNonEmptyString),
  /** Check a model within each role, as a delegation's target would choose it. */
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  /** The model that wrote the work a reviewer would check, as a review delegation states it. */
  authorModel: Schema.optional(TrimmedNonEmptyString),
  /** The kind of review discovery describes; every kind uses the reviewer's one list. */
  reviewScope: Schema.optional(AgentReviewScope),
});
export type AgentRolesInput = typeof AgentRolesInput.Type;
/** How one model and account in a role's list fared when the role was resolved. */
export const AgentPolicyCandidate = Schema.Struct({
  alias: Schema.String,
  model: Schema.String,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  reason: Schema.String,
  /** When an unavailable candidate returns, when a reset or cool-down end is known. */
  until: Schema.optional(IsoDateTime),
});
export type AgentPolicyCandidate = typeof AgentPolicyCandidate.Type;
export const AgentRolesResult = Schema.Struct({
  stance: Schema.optional(ResolvedDelegationStance),
  environmentId: EnvironmentId,
  policyHash: Sha256,
  policyRevision: TrimmedNonEmptyString,
  roles: Schema.Array(
    Schema.Struct({
      role: AgentRole,
      guidance: Schema.optional(Schema.String),
      instructions: Schema.optional(Schema.String),
      sourceAccess: Schema.Literals(["read-only", "scoped-write"]),
      /** Which of T3's two permission classes the role's tasks are in. */
      permissionClass: Schema.optional(Schema.Literals(["editor", "read-only"])),
      /** Present only for the narrow sets that read untrusted pages (browser and scout). */
      toolProfile: Schema.optional(AgentToolProfile),
      briefHash: Sha256,
      executionRequirement: Schema.optional(AgentExecutionRequirement),
      executionBoundary: Schema.optional(AgentExecutionBoundary),
      /** The role's tasks get bounded browser tasks while their project allows agent browsing. */
      browserTasks: Schema.optional(Schema.Boolean),
      selection: Schema.NullOr(ModelSelection),
      refusal: Schema.NullOr(TrimmedNonEmptyString),
      /**
       * Eligible models, one per routed model whichever accounts serve it, not preference order;
       * choose one with `target.model`.
       */
      models: Schema.Array(
        Schema.Struct({
          model: Schema.String,
          effort: Schema.optional(Schema.String),
          note: Schema.optional(Schema.String),
          /** At least one account can start it now. */
          available: Schema.Boolean,
          /** When unavailable: the earliest an account returns, when one is known. */
          returnsAt: Schema.optional(IsoDateTime),
        }),
      ),
      /** Models no account can serve now, each with its earliest return; absent when none is. */
      usageLimited: Schema.optional(Schema.Array(AgentPolicyCandidate)),
      /** Retired: no longer reported. Older servers listed overloaded accounts here. */
      overloaded: Schema.optional(Schema.Array(AgentPolicyCandidate)),
    }),
  ),
});
export type AgentRolesResult = typeof AgentRolesResult.Type;

/**
 * The source a finished isolated writer hands back for the lead to adopt. `quiescent` is
 * false when the workspace still has uncommitted changes outside the reported revision.
 */
export const AgentTaskHandoff = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  revision: Schema.NullOr(TrimmedNonEmptyString),
  quiescent: Schema.Boolean,
});
export type AgentTaskHandoff = typeof AgentTaskHandoff.Type;
