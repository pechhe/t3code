/**
 * Separate sidebar spaces (fork: `sidebar-separate-spaces`): a logical project group with its
 * own sidebar tab, disjoint from `Coding`. A space is named by its logical project key; `null`
 * is `Coding`, which keeps every other project, including No project.
 */

export type SidebarSpaceKey = string | null;

export interface SidebarSpaceConfig {
  readonly enabled: boolean;
  readonly hideGitControls: boolean;
  /**
   * Machines whose auto-settlement defaults were saved. Each is written once, so a later
   * Project → Threads edit there stands.
   */
  readonly settlementAppliedEnvironmentIds: readonly string[];
  /** Machines still to take the defaults, kept here so the notice outlives Settings. */
  readonly settlementUnapplied: readonly UnappliedCheckout[];
  /** Set by builds that wrote the defaults without tracking machines; nothing more is written. */
  readonly settlementDefaultsApplied?: true;
}

export type SidebarSpaceConfigs = Readonly<Record<string, SidebarSpaceConfig>>;

export interface SpaceProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface SpaceProjectGroup<TRef extends SpaceProjectRef = SpaceProjectRef> {
  /** The logical project key the sidebar groups the project under. */
  readonly projectKey: string;
  readonly memberProjectRefs: readonly TRef[];
  /** No project's group, which always stays in Coding. */
  readonly isScratch?: boolean;
}

/** Memory keys for `Coding` and the separate spaces, since `null` cannot key a record. */
export function spaceMemoryKey(space: SidebarSpaceKey): string {
  return space === null ? "" : `space:${space}`;
}

function scopedSpaceProjectKey(ref: SpaceProjectRef): string {
  return `${ref.environmentId}:${ref.projectId}`;
}

export function enabledSpaceKeys(configs: SidebarSpaceConfigs): ReadonlySet<string> {
  return new Set(Object.entries(configs).flatMap(([key, config]) => (config.enabled ? [key] : [])));
}

export function enableSpaceConfig(previous: SidebarSpaceConfig | undefined): SidebarSpaceConfig {
  return {
    hideGitControls: true,
    settlementAppliedEnvironmentIds: [],
    settlementUnapplied: [],
    ...previous,
    enabled: true,
  };
}

/** Turning a space off keeps its companion choice and the machines already written; its notice goes. */
export function disableSpaceConfig(previous: SidebarSpaceConfig | undefined): SidebarSpaceConfig {
  return { ...enableSpaceConfig(previous), enabled: false, settlementUnapplied: [] };
}

export function spaceHidesGitControls(config: SidebarSpaceConfig | undefined): boolean {
  return config?.enabled === true && config.hideGitControls;
}

/** A new draft in a space without Git controls works in place; existing threads keep theirs. */
export function resolveSpaceDraftEnvMode<TMode extends string>(
  config: SidebarSpaceConfig | undefined,
  envMode: TMode,
): TMode | "local" {
  return spaceHidesGitControls(config) ? "local" : envMode;
}

export interface SidebarSpaceMembership {
  /** Separate spaces with at least one project present, in first-seen project order. */
  readonly separateKeys: readonly string[];
  /** Scoped project key → the separate space it belongs to. Coding projects are absent. */
  readonly spaceByProjectKey: ReadonlyMap<string, string>;
  /** Scoped project keys of every project, so Coding's membership is the complement. */
  readonly projectKeys: readonly string[];
}

export function resolveSpaceMembership(
  groups: readonly SpaceProjectGroup[],
  configs: SidebarSpaceConfigs,
): SidebarSpaceMembership {
  const enabled = enabledSpaceKeys(configs);
  const separateKeys: string[] = [];
  const spaceByProjectKey = new Map<string, string>();
  const projectKeys: string[] = [];
  for (const group of groups) {
    // No project stays in Coding, even if a config's key collides with its group's.
    const separate = group.isScratch !== true && enabled.has(group.projectKey);
    if (separate && group.memberProjectRefs.length > 0) separateKeys.push(group.projectKey);
    for (const ref of group.memberProjectRefs) {
      const projectKey = scopedSpaceProjectKey(ref);
      projectKeys.push(projectKey);
      if (separate) spaceByProjectKey.set(projectKey, group.projectKey);
    }
  }
  return { separateKeys, spaceByProjectKey, projectKeys };
}

export function spaceOfProject(
  membership: SidebarSpaceMembership,
  ref: SpaceProjectRef,
): SidebarSpaceKey {
  return membership.spaceByProjectKey.get(scopedSpaceProjectKey(ref)) ?? null;
}

/** Whether a project's rows hide branch UI: its separate space has Git controls hidden. */
export function projectHidesGitControls(
  membership: SidebarSpaceMembership,
  configs: SidebarSpaceConfigs,
  ref: SpaceProjectRef,
): boolean {
  const space = spaceOfProject(membership, ref);
  return space !== null && spaceHidesGitControls(configs[space]);
}

/**
 * The project keys the active space lists, applied once ahead of every sidebar filter. Null
 * while no space is separate, so the sidebar behaves exactly as upstream's.
 */
export function resolveSpaceProjectKeys(
  membership: SidebarSpaceMembership,
  space: SidebarSpaceKey,
): ReadonlySet<string> | null {
  if (membership.separateKeys.length === 0) return null;
  return new Set(
    membership.projectKeys.filter(
      (projectKey) => (membership.spaceByProjectKey.get(projectKey) ?? null) === space,
    ),
  );
}

/** Combines the space partition with Coding's own project scope; null means unrestricted. */
export function intersectProjectScopes(
  space: ReadonlySet<string> | null,
  scope: ReadonlySet<string> | null,
): ReadonlySet<string> | null {
  if (space === null) return scope;
  if (scope === null) return space;
  return new Set([...scope].filter((key) => space.has(key)));
}

/** Server message search takes bare project ids, so excluded hits never use its result budget. */
export function spaceSearchProjectIds<TRef extends SpaceProjectRef>(
  refs: readonly TRef[],
  scope: ReadonlySet<string> | null,
): TRef["projectId"][] | null {
  if (scope === null) return null;
  return [
    ...new Set(
      refs.filter((ref) => scope.has(scopedSpaceProjectKey(ref))).map((ref) => ref.projectId),
    ),
  ];
}

/** `All | Champions` belongs to Coding; a separate space always lists everything it holds. */
export function resolveSpaceInboxFilter<TFilter extends string>(
  space: SidebarSpaceKey,
  filter: TFilter,
): TFilter | "all" {
  return space === null ? filter : "all";
}

/**
 * The open route decides the space when it shows a thread or draft, so palette jumps, links and
 * Back land on the right tab; other routes keep the last chosen one if it still exists.
 */
export function resolveActiveSpaceKey(input: {
  readonly membership: SidebarSpaceMembership;
  readonly routeProject: SpaceProjectRef | null;
  readonly storedSpace: SidebarSpaceKey;
}): SidebarSpaceKey {
  const { membership, routeProject, storedSpace } = input;
  if (routeProject !== null) return spaceOfProject(membership, routeProject);
  return storedSpace !== null && membership.separateKeys.includes(storedSpace) ? storedSpace : null;
}

export interface SpaceGroup<TRef extends SpaceProjectRef> {
  readonly projectKey: string;
  readonly environmentId: string;
  readonly id: string;
  readonly archived: boolean;
  readonly memberProjectRefs: readonly TRef[];
}

/** The project groups a space lists: its own group, or every group outside the separate spaces. */
export function filterSpaceGroups<TGroup extends { readonly projectKey: string }>(
  groups: readonly TGroup[],
  membership: SidebarSpaceMembership,
  space: SidebarSpaceKey,
): readonly TGroup[] {
  if (membership.separateKeys.length === 0) return groups;
  return groups.filter((group) =>
    space === null
      ? !membership.separateKeys.includes(group.projectKey)
      : group.projectKey === space,
  );
}

function primaryMemberRef<TRef extends SpaceProjectRef>(group: SpaceGroup<TRef>): TRef | null {
  return (
    group.memberProjectRefs.find(
      (ref) => ref.environmentId === group.environmentId && ref.projectId === group.id,
    ) ??
    group.memberProjectRefs[0] ??
    null
  );
}

export interface LaunchOwner {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface SpaceLaunchContext<TRef> {
  readonly activeThread?: LaunchOwner | null | undefined;
  readonly activeDraftThread?: LaunchOwner | null | undefined;
  readonly defaultProjectRef: TRef | null;
}

export type SpaceLaunch<TRef, TContext> =
  | { readonly kind: "space"; readonly projectRef: TRef }
  | {
      readonly kind: "coding";
      readonly context: TContext;
      readonly groupCount: number;
      readonly openGroupCount: number;
    };

/**
 * The one launch rule behind the sidebar's New thread and Cmd+N. In a separate space the draft
 * opens straight in that space's project, on the viewed thread's machine when it has a checkout
 * there. In Coding, separate-space threads and last-used projects are ignored, so a Coding with
 * one project still lands there after working in a separate space.
 */
export function resolveSpaceLaunch<
  TRef extends SpaceProjectRef,
  TContext extends SpaceLaunchContext<TRef>,
>(input: {
  readonly membership: SidebarSpaceMembership;
  readonly space: SidebarSpaceKey;
  readonly groups: readonly SpaceGroup<TRef>[];
  readonly context: TContext;
}): SpaceLaunch<TRef, TContext> | null {
  const { membership, space, groups, context } = input;
  const viewed = context.activeThread ?? context.activeDraftThread ?? null;
  if (space !== null) {
    const group = groups.find((candidate) => candidate.projectKey === space);
    if (!group) return null;
    const viewedMember =
      viewed === null
        ? undefined
        : group.memberProjectRefs.find(
            (ref) =>
              ref.environmentId === viewed.environmentId && ref.projectId === viewed.projectId,
          );
    const sameMachineMember =
      viewed === null
        ? undefined
        : group.memberProjectRefs.find((ref) => ref.environmentId === viewed.environmentId);
    const projectRef = viewedMember ?? sameMachineMember ?? primaryMemberRef(group);
    return projectRef === null ? null : { kind: "space", projectRef };
  }
  const codingGroups = filterSpaceGroups(groups, membership, null);
  const isSeparate = (owner: LaunchOwner | null | undefined) =>
    owner != null && spaceOfProject(membership, owner) !== null;
  const openCodingGroups = codingGroups.filter((group) => !group.archived);
  const singleCodingRef =
    openCodingGroups.length === 1 ? primaryMemberRef(openCodingGroups[0]!) : null;
  const defaultProjectRef =
    // Last-used in a separate space says nothing about Coding, so Coding's own project stands in.
    isSeparate(context.defaultProjectRef) ? singleCodingRef : context.defaultProjectRef;
  return {
    kind: "coding",
    groupCount: codingGroups.length,
    openGroupCount: openCodingGroups.length,
    context: {
      ...context,
      activeThread: isSeparate(context.activeThread) ? undefined : context.activeThread,
      activeDraftThread: isSeparate(context.activeDraftThread) ? null : context.activeDraftThread,
      defaultProjectRef,
    },
  };
}

export type SpaceRouteMemory =
  | {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
      /**
       * The project that put the thread in this space, so it can return after its shell leaves
       * the client, as older settled threads do once closed. Absent in older memory.
       */
      readonly projectId?: string;
    }
  | { readonly kind: "draft"; readonly draftId: string };

export type SpaceRestoreTarget<TThreadRef> =
  | { readonly kind: "thread"; readonly threadRef: TThreadRef }
  | { readonly kind: "draft"; readonly draftId: string }
  | { readonly kind: "new" };

/** A remembered thread as the client holds it now, or null once its shell has left the client. */
export interface SpaceRestoreThread {
  readonly archivedAt: string | null;
  /** The project that decides its space (`resolveRouteSpaceProject`), or null when unknown. */
  readonly spaceProject: SpaceProjectRef | null;
}

/**
 * Where switching to a space goes: its last thread or draft, a draft's promoted thread once it
 * has sent, and a fresh draft when the remembered one was discarded, deleted, archived, moved to
 * another space or never existed. A thread whose shell left the client, such as a closed older
 * settled one, returns by the project it was remembered with; its route loads it again.
 */
export function resolveSpaceRestoreTarget<
  TThreadRef extends { readonly environmentId: string; readonly threadId: string },
  TDraft extends SpaceProjectRef & { readonly promotedTo?: TThreadRef | null | undefined },
>(input: {
  readonly membership: SidebarSpaceMembership;
  readonly space: SidebarSpaceKey;
  readonly remembered: SpaceRouteMemory | undefined;
  readonly readThread: (ref: {
    environmentId: string;
    threadId: string;
  }) => SpaceRestoreThread | null;
  readonly readDraft: (draftId: string) => TDraft | null;
}): SpaceRestoreTarget<TThreadRef | { environmentId: string; threadId: string }> {
  const { membership, space, remembered, readThread, readDraft } = input;
  const inSpace = (project: SpaceProjectRef | null) =>
    project !== null && spaceOfProject(membership, project) === space;
  const threadInSpace = (
    ref: { readonly environmentId: string; readonly threadId: string },
    rememberedProject: SpaceProjectRef | null,
  ) => {
    const thread = readThread(ref);
    return thread === null
      ? inSpace(rememberedProject)
      : thread.archivedAt === null && inSpace(thread.spaceProject);
  };
  if (remembered === undefined) return { kind: "new" };
  if (remembered.kind === "thread") {
    const threadRef = { environmentId: remembered.environmentId, threadId: remembered.threadId };
    const rememberedProject =
      remembered.projectId === undefined
        ? null
        : { environmentId: remembered.environmentId, projectId: remembered.projectId };
    return threadInSpace(threadRef, rememberedProject)
      ? { kind: "thread", threadRef }
      : { kind: "new" };
  }
  const draft = readDraft(remembered.draftId);
  if (draft === null) return { kind: "new" };
  if (draft.promotedTo != null) {
    return threadInSpace(draft.promotedTo, draft)
      ? { kind: "thread", threadRef: draft.promotedTo }
      : { kind: "new" };
  }
  return inSpace(draft) ? { kind: "draft", draftId: remembered.draftId } : { kind: "new" };
}

function spaceOfMemoryKey(key: string): SidebarSpaceKey {
  return key.startsWith("space:") ? key.slice("space:".length) : null;
}

/** Drops a thread confirmed missing from every space's memory, naming the spaces that held it. */
export function forgetRememberedThread(
  memory: Readonly<Record<string, SpaceRouteMemory>>,
  ref: { readonly environmentId: string; readonly threadId: string },
): {
  readonly memory: Readonly<Record<string, SpaceRouteMemory>>;
  readonly spaces: SidebarSpaceKey[];
} {
  const spaces: SidebarSpaceKey[] = [];
  const kept = Object.fromEntries(
    Object.entries(memory).filter(([key, entry]) => {
      const held =
        entry.kind === "thread" &&
        entry.environmentId === ref.environmentId &&
        entry.threadId === ref.threadId;
      if (held) spaces.push(spaceOfMemoryKey(key));
      return !held;
    }),
  );
  return { memory: spaces.length === 0 ? memory : kept, spaces };
}

/**
 * The separate space a confirmed-missing thread route falls back into with a fresh draft: one
 * that remembered the thread, else the space on show. Null means the usual home redirect.
 */
export function resolveMissingThreadSpace(input: {
  readonly membership: SidebarSpaceMembership;
  readonly rememberedBy: readonly SidebarSpaceKey[];
  readonly selectedSpace: SidebarSpaceKey;
}): string | null {
  const { membership, rememberedBy, selectedSpace } = input;
  const isSeparate = (space: SidebarSpaceKey): space is string =>
    space !== null && membership.separateKeys.includes(space);
  return rememberedBy.find(isSeparate) ?? (isSeparate(selectedSpace) ? selectedSpace : null);
}

/**
 * What a foreground route does once its thread is confirmed missing. A separate space opens a
 * fresh draft even when the thread was its machine's last, since the space still has a project
 * to start in; only the home redirect waits for the machine to hold other threads or drafts.
 */
export function resolveMissingThreadFallback(input: {
  readonly background: boolean;
  readonly environmentHasAnyThreads: boolean;
}): { readonly launchesSpaceDraft: boolean; readonly goesHome: boolean } {
  return {
    launchesSpaceDraft: !input.background,
    goesHome: !input.background && input.environmentHasAnyThreads,
  };
}

export interface SpaceAttentionSignal {
  /** The row status the sidebar shows (`resolveSidebarRowStatus`). */
  readonly status: string;
  /** When a snooze woke the thread (`threadWokeAt`), or null. */
  readonly wokeAt: string | null;
  readonly lastVisitedAt: string | null | undefined;
  readonly settled: boolean;
}

const NEEDS_YOU_STATUSES: ReadonlySet<string> = new Set(["approval", "input", "request"]);

function isBefore(earlier: string | null | undefined, later: string): boolean {
  if (earlier == null) return true;
  const earlierMs = Date.parse(earlier);
  const laterMs = Date.parse(later);
  return Number.isNaN(earlierMs) || Number.isNaN(laterMs) ? earlier < later : earlierMs < laterMs;
}

/**
 * The quiet dot on an inactive space tab: a thread needs the user, failed unseen, or woke from a
 * snooze since the user last visited it or the space. Working threads and plain unread
 * completions stay quiet.
 */
export function spaceNeedsAttention(
  signals: readonly SpaceAttentionSignal[],
  spaceVisitedAt: string | null,
): boolean {
  return signals.some(
    (signal) =>
      NEEDS_YOU_STATUSES.has(signal.status) ||
      signal.status === "failed" ||
      (signal.wokeAt !== null &&
        !signal.settled &&
        isBefore(signal.lastVisitedAt, signal.wokeAt) &&
        isBefore(spaceVisitedAt, signal.wokeAt)),
  );
}

/** The tabs that show a dot: inactive spaces with a thread that needs the user. */
export function spacesNeedingAttention<TThread extends SpaceProjectRef>(input: {
  readonly membership: SidebarSpaceMembership;
  readonly activeSpace: SidebarSpaceKey;
  readonly threads: readonly TThread[];
  readonly signalOf: (thread: TThread) => SpaceAttentionSignal;
  readonly visitedAt: Readonly<Record<string, string>>;
}): ReadonlySet<SidebarSpaceKey> {
  const { membership, activeSpace, threads, signalOf, visitedAt } = input;
  const signalsBySpace = new Map<SidebarSpaceKey, SpaceAttentionSignal[]>();
  if (membership.separateKeys.length === 0) return new Set();
  for (const thread of threads) {
    const space = spaceOfProject(membership, thread);
    if (space === activeSpace) continue;
    const signals = signalsBySpace.get(space) ?? [];
    signals.push(signalOf(thread));
    signalsBySpace.set(space, signals);
  }
  return new Set(
    [...signalsBySpace].flatMap(([space, signals]) =>
      spaceNeedsAttention(signals, visitedAt[spaceMemoryKey(space)] ?? null) ? [space] : [],
    ),
  );
}

export const SEPARATE_SPACE_SETTLEMENT_DEFAULTS = {
  sidebarAutoSettleAfterDays: null,
  sidebarAutoSettleOnMerge: false,
} as const;

export interface SettlementCheckout {
  readonly environmentId: string;
  readonly label: string;
  readonly connected: boolean;
  readonly writable: boolean;
}

export type UnappliedCheckout = {
  readonly environmentId: string;
  readonly label: string;
  readonly reason: "disconnected" | "unwritable" | "failed";
};

/**
 * Which of the group's machines take the one-shot defaults now, and which are reported. Machines
 * already written are left alone, so a retry never overwrites a later Project → Threads edit.
 */
export function planSettlementDefaults(
  checkouts: readonly SettlementCheckout[],
  config: SidebarSpaceConfig | undefined,
): {
  readonly writableEnvironmentIds: readonly string[];
  readonly unapplied: readonly UnappliedCheckout[];
} {
  if (config?.settlementDefaultsApplied === true)
    return { writableEnvironmentIds: [], unapplied: [] };
  const seen = new Set<string>(config?.settlementAppliedEnvironmentIds);
  const writableEnvironmentIds: string[] = [];
  const unapplied: UnappliedCheckout[] = [];
  for (const checkout of checkouts) {
    if (seen.has(checkout.environmentId)) continue;
    seen.add(checkout.environmentId);
    if (!checkout.connected) {
      unapplied.push({ ...pickCheckout(checkout), reason: "disconnected" });
    } else if (!checkout.writable) {
      unapplied.push({ ...pickCheckout(checkout), reason: "unwritable" });
    } else {
      writableEnvironmentIds.push(checkout.environmentId);
    }
  }
  return { writableEnvironmentIds, unapplied };
}

function pickCheckout(checkout: SettlementCheckout) {
  return { environmentId: checkout.environmentId, label: checkout.label };
}

/** Adds the machines whose write failed to those skipped up front, without repeating any. */
export function mergeUnappliedCheckouts(
  skipped: readonly UnappliedCheckout[],
  failed: readonly { readonly environmentId: string; readonly label: string }[],
): readonly UnappliedCheckout[] {
  const known = new Set(skipped.map((checkout) => checkout.environmentId));
  return [
    ...skipped,
    ...failed
      .filter((checkout) => !known.has(checkout.environmentId))
      .map((checkout) => ({ ...checkout, reason: "failed" as const })),
  ];
}

/**
 * Records a settlement pass: machines saved join the applied list and leave the notice, and the
 * pass's unapplied machines replace their own entries in it. Passes may overlap on different
 * machines, so neither drops the other's entries. A space turned off meanwhile keeps no notice.
 */
export function recordSettlementOutcome(
  config: SidebarSpaceConfig,
  outcome: {
    readonly appliedEnvironmentIds: readonly string[];
    readonly unapplied: readonly UnappliedCheckout[];
  },
): SidebarSpaceConfig {
  const applied = [
    ...new Set([...config.settlementAppliedEnvironmentIds, ...outcome.appliedEnvironmentIds]),
  ];
  const appliedSet = new Set(applied);
  const replaced = new Set(outcome.unapplied.map((checkout) => checkout.environmentId));
  return {
    ...config,
    settlementAppliedEnvironmentIds: applied,
    settlementUnapplied: config.enabled
      ? [
          ...config.settlementUnapplied.filter((checkout) => !replaced.has(checkout.environmentId)),
          ...outcome.unapplied,
        ].filter((checkout) => !appliedSet.has(checkout.environmentId))
      : [],
  };
}
