import {
  type EnvironmentId,
  type ModelSelection,
  type ServerSettings,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type UsageLimitsReport,
  type ProviderInstanceId,
  type ProviderConsumeResetCreditInput,
  type ServerProviderSlashCommand,
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import {
  antigravityWindowGoverns,
  pickAccount,
  pooledModelOf,
  pooledModels,
  usageMeterOf,
} from "./accountPools.ts";
import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";

const MINUTE = 60_000;

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string,
) {
  const slotKey = model?.split("/")[0];
  const slot =
    provider?.driver === "pi"
      ? provider.usageSlots?.find((candidate) => candidate.accountKey === slotKey)
      : undefined;
  const limits = slot?.usageLimits ?? provider?.usageLimits;
  const windows = limits?.windows ?? [];
  const exhausted = windows.filter(
    (window) =>
      (window.usedPercent ?? 0) >= 100 &&
      (model === undefined || window.modelIds === undefined || window.modelIds.includes(model)) &&
      (model === undefined ||
        window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")) &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  if (model === undefined) return exhausted[0];
  switch (provider === undefined ? undefined : usageMeterOf(provider, model)) {
    case "cursor": {
      const api = exhausted.find((window) => window.id === "apiPercentUsed");
      const auto = exhausted.find((window) => window.id === "autoPercentUsed");
      return /^(auto|default|grok|composer)/.test(model) ? auto && api : api;
    }
    case "antigravity": {
      // A saved default is an alias of the model the instance advertises as its default.
      const slug = provider?.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      return exhausted.find((window) => antigravityWindowGoverns(window.id, slug));
    }
    case "codex": {
      // Seat-based plans spend credits only past their plan windows, so the credit cap blocks only plans without them.
      const hasPlanWindows = windows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return exhausted.find((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "opencode":
      return exhausted.find(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return exhausted[0];
  }
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || !input.fallbackSelection) return unchanged;
  // A routed model the server can still place on another account keeps the user's choice.
  const routed =
    input.settings === undefined || selection.pinned === true
      ? undefined
      : pooledModelOf(pooledModels(input.providers, input.settings), selection);
  if (
    routed !== undefined &&
    pickAccount(routed, { blocks: [], nowMs: input.now }).type === "account"
  )
    return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const window = exhaustedUsageWindow(provider, input.now, selection.model);
  const fallback = input.providers.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !provider ||
    !window ||
    !fallback?.enabled ||
    !fallback.installed ||
    fallback.auth.status === "unauthenticated" ||
    !isProviderAvailable(fallback) ||
    exhaustedUsageWindow(fallback, input.now, input.fallbackSelection.model) ||
    (input.settings &&
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        fallback.instanceId,
      ))
  )
    return unchanged;
  return {
    selection: input.fallbackSelection,
    fallback: { provider, resetsAt: window.resetsAt ?? null },
  };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in T3 Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

export function providersWithLimits(
  providers: readonly ServerProvider[],
): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

/** Limits the user chose not to see: whole drivers, and single slots (environment, instance, account). */
export interface HiddenLimits {
  /** Every limit of these drivers, their sub-provider slots included. */
  readonly drivers: ReadonlySet<ServerProvider["driver"]>;
  /** These drivers' own limits, leaving their sub-provider slots on show. */
  readonly ownLimits: ReadonlySet<ServerProvider["driver"]>;
  readonly slots: ReadonlySet<string>;
}

const hiddenSlotKey = (environmentId: string, instanceId: string, accountKey: string) =>
  environmentId + "|" + instanceId + "|" + accountKey;

/** What hiding these pools hides: a sub-provider card its slots, a provider card its own limits. */
export function hiddenLimitsOf(pools: readonly LimitPool[]): HiddenLimits {
  return {
    drivers: new Set(),
    ownLimits: new Set(
      pools.filter((pool) => pool.service === undefined).map((pool) => pool.driver),
    ),
    slots: new Set(
      pools.flatMap((pool) =>
        pool.service === undefined
          ? []
          : pool.accounts.flatMap(({ slot, environments }) =>
              slot
                ? environments.map(({ environmentId }) =>
                    hiddenSlotKey(environmentId, slot.instanceId, slot.accountKey),
                  )
                : [],
            ),
      ),
    ),
  };
}

/** The presentations without hidden limits, so their cards, notices and links all go. */
export function withoutHiddenLimits<
  P extends (LimitPresentations extends ReadonlyMap<EnvironmentId, infer V> ? V : never),
>(
  presentations: ReadonlyMap<EnvironmentId, P>,
  hidden: HiddenLimits,
): ReadonlyMap<EnvironmentId, P> {
  if (hidden.drivers.size === 0 && hidden.ownLimits.size === 0 && hidden.slots.size === 0) {
    return presentations;
  }
  const hiddenDriver = (driver: ServerProvider["driver"]) =>
    hidden.drivers.has(driver) || hidden.ownLimits.has(driver);
  return new Map(
    [...presentations].map(([id, presentation]) => {
      const config = presentation.serverConfig;
      if (config === null) return [id, presentation] as const;
      return [
        id,
        {
          ...presentation,
          serverConfig: {
            ...config,
            providers: config.providers
              .filter((provider) => !hidden.drivers.has(provider.driver))
              .map((provider) =>
                provider.usageSlots === undefined && !hidden.ownLimits.has(provider.driver)
                  ? provider
                  : {
                      ...provider,
                      ...(hidden.ownLimits.has(provider.driver) ? { usageLimits: undefined } : {}),
                      usageSlots: provider.usageSlots?.filter(
                        (slot) =>
                          !hidden.slots.has(
                            hiddenSlotKey(id, provider.instanceId, slot.accountKey),
                          ),
                      ),
                    },
              ),
            usageLimitSources: config.usageLimitSources?.flatMap((source) => {
              const accounts = source.accounts.filter((account) => !hiddenDriver(account.driver));
              // A source left empty by hiding is hidden too, not reported as having no accounts.
              return accounts.length === 0 && source.accounts.length > 0
                ? []
                : [{ ...source, accounts }];
            }),
          },
        },
      ] as const;
    }),
  );
}

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly driver: ServerProvider["driver"];
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status === "authenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        const key = `${provider.driver}\0${external.url}`;
        const existing = links.get(key);
        links.set(key, {
          ...external,
          driver: provider.driver,
          message: existing?.message ?? provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(existing?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  /**
   * Set when the account is one credential inside a multi-account instance, as Pi's are.
   * Slots group and sort on their own instead of sharing their instance's row.
   */
  readonly slot?: {
    readonly instanceId: ProviderInstanceId;
    readonly accountKey: string;
    /** The sub-provider the account signs in to, such as `antigravity`; its logins share a card. */
    readonly service: string;
    /** Fingerprint of the credential, the same on every machine that holds it. */
    readonly account?: string;
    /** Billed per use, so its spend matters rather than an allowance. */
    readonly metered?: boolean;
    /** What T3 recorded spending through it this month (or budget cycle). */
    readonly spentUsd?: number;
  };
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  /**
   * Each environment's routing account (`accountIdOf`) this card's account belongs to: an instance
   * id, or `instanceId:service` for a Pi sub-provider, whose logins share it. Empty for a hub account.
   */
  readonly routes: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly accountId: string;
  }>;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  const sources = new Map<
    string,
    { source: UsageLimitSourceSnapshot; environmentLabels: Set<string> }
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind !== "http" || !source.quotaAccounts?.length) continue;
      const key = hubIdentity(environmentId, source);
      const seen = sources.get(key);
      const environmentLabels = seen?.environmentLabels ?? new Set<string>();
      environmentLabels.add(presentation.entry.target.label);
      const freshest =
        seen && Date.parse(seen.source.checkedAt) >= Date.parse(source.checkedAt)
          ? seen.source
          : source;
      sources.set(key, { source: freshest, environmentLabels });
    }
  }
  return [...sources].map(([key, { source, environmentLabels }]) => ({
    ...source,
    key,
    label:
      presentations.size > 1 && environmentLabels.size === 1
        ? `${[...environmentLabels][0]} · ${source.label}`
        : source.label,
  }));
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const displayName = previous.displayName ?? next.displayName;
    accounts.set(key, {
      ...previous,
      displayName:
        hubEmail &&
        displayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase()
          ? null
          : displayName,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      routes: [
        ...previous.routes,
        ...next.routes.filter(
          (route) => !previous.routes.some((seen) => seen.environmentId === route.environmentId),
        ),
      ],
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      merge(nativeRowKey(resolveKey, environmentId, provider), {
        key: `${environmentId}:${provider.instanceId}`,
        driver: provider.driver,
        displayName: provider.displayName?.trim() || null,
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        routes: [{ environmentId, accountId: provider.instanceId }],
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: provider.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  // One instance can hold several accounts' credentials, as Pi does; each is its own row.
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (!provider.enabled || provider.usageSlots === undefined) continue;
      for (const slot of provider.usageSlots) {
        const service = slot.accountKey.split(":")[0]!;
        // Budgets and spend are each machine's own, so a login stays one account per machine.
        merge(`${environmentId}:${provider.instanceId}:${slot.accountKey}`, {
          key: `${environmentId}:${provider.instanceId}:${slot.accountKey}`,
          driver: provider.driver,
          // The card is headed by the service, so each login is named by what follows it.
          displayName: slot.label.startsWith(`${service} · `)
            ? slot.label.slice(service.length + 3)
            : slot.label,
          email: undefined,
          plan: undefined,
          accentColor: provider.accentColor,
          slot: {
            instanceId: provider.instanceId,
            accountKey: slot.accountKey,
            service,
            ...(slot.account ? { account: slot.account } : {}),
            ...(slot.metered ? { metered: true } : {}),
            ...(slot.spentUsd === undefined ? {} : { spentUsd: slot.spentUsd }),
          },
          environments: [{ environmentId, label }],
          sourceLabel: null,
          routes: [{ environmentId, accountId: `${provider.instanceId}:${service}` }],
          redeem: null,
          limits: slot.usageLimits,
        });
      }
    }
  }
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          routes: [],
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(row)) continue;
        shownRows.add(row);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    (LimitPoolMember | { readonly account: LimitAccount; readonly window: null }) & {
      /** The account's `planCapacity`, so a bar can size its segment by real allowance. */
      readonly capacity: number;
    }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  /** Set for a card of accounts inside one sub-provider, such as Pi's Antigravity logins. */
  readonly service?: string;
  /** The machine a sub-provider card reads, named when the service is on several machines. */
  readonly machine?: string;
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

/** One allowance's windows, such as its 5-hour and weekly limits, shown together in one card. */
export interface LimitWindowGroup {
  /** The allowance, named when the windows' labels name it (Gemini in "Gemini · Weekly"). */
  readonly family: string | null;
  readonly windows: ReadonlyArray<{ readonly window: LimitPoolWindow; readonly level: string }>;
}

const LIMIT_LABEL_SEPARATOR = " · ";
const LIMIT_LEVEL = /^(session|\d+-hour|daily|weekly|monthly)$/i;

/**
 * Groups a pool's shown windows by the allowance their label names around its level: "Gemini ·
 * 5-hour" and "Gemini · Weekly" share a card, "Weekly · Fable" stands apart from plain "Weekly".
 * A label naming no level, such as Cursor's "Cursor Models", is an allowance of its own.
 */
export function groupLimitWindows(pool: LimitPool): readonly LimitWindowGroup[] {
  const groups = new Map<
    string,
    { family: string | null; windows: LimitWindowGroup["windows"][number][] }
  >();
  for (const window of displayLimitWindows(pool)) {
    // A pay-as-you-go account's budget is shown in money on its spend card, not as a level.
    if (window.id === "budget" && window.members.every(({ account }) => account.slot?.metered)) {
      continue;
    }
    const parts = window.label.split(LIMIT_LABEL_SEPARATOR);
    const levelAt = parts.findIndex((part) => LIMIT_LEVEL.test(part.trim()));
    const family =
      levelAt < 0
        ? null
        : parts.filter((_, index) => index !== levelAt).join(LIMIT_LABEL_SEPARATOR) || null;
    const level = levelAt < 0 ? window.label : parts[levelAt]!;
    const key = levelAt < 0 ? "label:" + window.kind + ":" + window.id : "family:" + (family ?? "");
    const group = groups.get(key);
    if (group) group.windows.push({ window, level });
    else groups.set(key, { family, windows: [{ window, level }] });
  }
  return [...groups.values()];
}

/** Names a pool the same way across refreshes, so a choice about it (hiding it) sticks. */
export function limitPoolKey(pool: LimitPool): string {
  return pool.service === undefined
    ? pool.driver
    : `${pool.driver}:${pool.service}:${pool.accounts[0]?.environments[0]?.environmentId ?? ""}`;
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function antigravityWindowGroup(window: Pick<ServerProviderUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  const separator = window.label.indexOf(" · ");
  const labelGroup = separator > 0 ? window.label.slice(0, separator).trim().toLowerCase() : null;
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase() ?? null;
  const key =
    (labelGroup !== "antigravity" ? labelGroup : null) ?? idPrefix ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerProvider["driver"] | undefined,
  left: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
>(driver: ServerProvider["driver"] | undefined, windows: readonly T[]): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  // A slot's windows belong to its own sub-provider, so pooling them with its instance's
  // driver-wide windows would average two different allowances into one figure.
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  const byService = new Map<string, LimitAccount[]>();
  const add = <K>(groups: Map<K, LimitAccount[]>, key: K, account: LimitAccount) => {
    const list = groups.get(key);
    if (list) list.push(account);
    else groups.set(key, [account]);
  };
  for (const account of accounts) {
    if (account.slot === undefined) add(byDriver, account.driver, account);
    else {
      const machine = account.environments[0]?.environmentId;
      add(byService, `${machine}:${account.driver}:${account.slot.service}`, account);
    }
  }
  const serviceMachines = new Map<string, number>();
  for (const [first] of byService.values()) {
    const service = first!.slot!.service;
    serviceMachines.set(service, (serviceMachines.get(service) ?? 0) + 1);
  }
  const sortPool = (driver: ServerProvider["driver"], members: readonly LimitAccount[]) => {
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  };
  return [
    ...[...byDriver].map(([driver, members]) => sortPool(driver, members)),
    ...[...byService.values()].map((members) => {
      const service = members[0]!.slot!.service;
      const machine = members[0]!.environments[0]?.label;
      return {
        ...sortPool(members[0]!.driver, members),
        service,
        ...(machine && serviceMachines.get(service)! > 1 ? { machine } : {}),
      };
    }),
  ];
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function accountPlanCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return /\d+(?:\.\d+)?\s*x\b/i.test(account.plan)
      ? planCapacity(account.plan)
      : CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex ids name slots, so pool by kind; other drivers' ids identify distinct allowances.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" ? window.kind : `${window.kind}:${window.id}`;
}

/**
 * How much quota an account holds relative to its provider's base plan, read from the
 * multiplier in the plan label: Max 20x is 20, Max 5x is 5, Pro or a label without one is 1.
 * Percentages from different plans are shares of different allowances, so pools weigh each
 * account by this rather than averaging them.
 */
export function planCapacity(plan: string | undefined): number {
  const multiplier = Number(plan?.match(/(\d+(?:\.\d+)?)\s*x\b/i)?.[1]);
  return multiplier > 0 ? multiplier : 1;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => accountPlanCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map((account) => ({
        ...(memberByAccount.get(account.key) ?? { account, window: null }),
        capacity: planCapacity(account.plan),
      })),
      usedPercent: Math.round(usedPercent),
      remainingPercent: Math.round(100 - usedPercent),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      paceRemainingPercent: meanElapsed === null ? null : Math.round((1 - meanElapsed) * 100),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

function limitsNotice(limits: ServerProviderUsageLimits): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? "Could not read limits.";
  }
  return limits.windows.length === 0 ? "No limits reported." : null;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

export function usageLimitDisplayPercent(remaining: number, showUsed: boolean): number {
  return showUsed ? 100 - remaining : remaining;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// The remaining view places even pace at time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map((provider) => provider.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(provider.driver)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = provider.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, sources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of providersWithLimits(providers)) {
    if (!drivers.has(provider.driver) || !provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const snapshot = { provider, limits: provider.usageLimits };
    const key = accountKey ?? `instance:${provider.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limits.windows.length && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const orderedLimits = withOrderedWindows(provider.driver, limits);
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}
