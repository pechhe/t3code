import {
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ThreadId,
  type ThreadUsageStats,
  UsageDay,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import type { TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  type AntigravityWindowFamily,
  antigravityFamilyLabel,
  dedupeRecords,
  downsampleTurns,
  estimateWeeklyQuotas,
  floorToHour,
  hasIncompleteRelevantSource,
  matchingQuotaWindows,
  pickAntigravityWeeklyWindows,
  pickWeeklyWindow,
  priceThreadRecord,
  quantizeHourlyUntil,
  scanPiSession,
  scanTranscript,
  slotQuotaLabel,
  sourcePathsOverlap,
  sumBucket,
  type SessionRecords,
  type TranscriptScan,
  usesHourlyBuckets,
  utcDay,
  type WeeklyQuotaWindow,
  weeklyWindowStart,
} from "./threadUsage.logic.ts";
import * as UsageService from "./UsageService.ts";

// A cold usage cache rescans every transcript; the popover shows quotas only when one is warm.
const SUMMARY_TIMEOUT_MS = 5_000;
const TRANSCRIPT_READ_CONCURRENCY = 4;

const usageReaders = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
    driver.usage === undefined ? [] : [[driver.driverKind as string, driver.usage] as const],
  ),
);

interface SessionRow {
  readonly thread_id: string;
  readonly driver: string;
  readonly provider_instance_id: string;
  readonly native_id: string | null;
}

export interface ReadThreadUsageOptions {
  /** Include account-wide weekly quota share (caller must hold diagnostics:read). */
  readonly includeQuotas?: boolean;
}

/** Usage of one thread and its delegated helpers (fork/differences.md `thread-usage-stats`). */
export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly readThreadUsage: (
      threadId: ThreadId,
      options?: ReadThreadUsageOptions,
    ) => Effect.Effect<ThreadUsageStats>;
  }
>()("t3/usage/ThreadUsageService") {}

function unionSourcePaths(
  instanceIds: readonly string[],
  instanceSourcePaths?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> | undefined {
  if (instanceSourcePaths === undefined || instanceSourcePaths.size === 0) return undefined;
  let foundAny = false;
  const union = new Set<string>();
  for (const id of instanceIds) {
    const paths = instanceSourcePaths.get(id);
    if (paths === undefined) continue;
    foundAny = true;
    for (const dir of paths) union.add(dir);
  }
  return foundAny ? union : undefined;
}

interface ProviderOwnership {
  readonly ownerId: string;
  readonly sourcePaths: ReadonlySet<string> | undefined;
  readonly providerFingerprint: string | undefined;
  readonly slotFingerprints: ReadonlyMap<string, string | undefined>;
}

/** Matches a Pi Antigravity slot to native Antigravity instances only on a proven credential match. */
function matchNativeAntigravityByFingerprint(
  providers: ReadonlyArray<ServerProvider>,
  credentialFingerprint: string | undefined,
  instanceSourcePaths?: ReadonlyMap<string, ReadonlySet<string>>,
): {
  readonly ownerIds: ReadonlySet<string>;
  readonly sourcePaths?: ReadonlySet<string>;
  readonly entries: ReadonlyArray<{
    readonly window: ServerProviderUsageWindow;
    readonly family: AntigravityWindowFamily | null;
  }>;
} | null {
  if (credentialFingerprint === undefined || credentialFingerprint.length === 0) return null;
  const matched = providers.filter(
    (provider) =>
      provider.driver === "antigravity" &&
      provider.usageLimits?.credentialFingerprint?.trim() === credentialFingerprint,
  );
  if (matched.length === 0) return null;
  const allInstanceIds = matched.flatMap((provider) => [
    provider.instanceId,
    ...(provider.formerInstanceIds ?? []),
  ]);
  const sourcePaths = unionSourcePaths(allInstanceIds, instanceSourcePaths);
  const activeWithWindows = matched
    .filter((provider) => provider.status !== "disabled" && provider.enabled !== false)
    .map((provider) =>
      provider.usageLimits === undefined
        ? []
        : pickAntigravityWeeklyWindows(provider.usageLimits.windows),
    )
    .find((entries) => entries.length > 0);
  return {
    ownerIds: new Set(matched.map((provider) => provider.instanceId)),
    ...(sourcePaths === undefined ? {} : { sourcePaths }),
    entries: activeWithWindows ?? [],
  };
}

export function quotaWindows(
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  instanceSourcePaths?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyArray<WeeklyQuotaWindow> {
  const windows: WeeklyQuotaWindow[] = [];

  // Include disabled instances in ownership checks because UsageService still scans configured disabled roots.
  const ownersByProvider = new Map<UsageProviderKind, ProviderOwnership[]>();
  for (const provider of providers) {
    const usageProvider = usageReaders.get(provider.driver)?.provider;
    if (usageProvider === undefined) continue;
    const instanceIds = [provider.instanceId, ...(provider.formerInstanceIds ?? [])];
    const slotFingerprints = new Map<string, string | undefined>();
    for (const slot of provider.usageSlots ?? []) {
      slotFingerprints.set(
        slot.accountKey,
        slot.usageLimits.credentialFingerprint?.trim() || slot.account?.trim() || undefined,
      );
    }
    const list = ownersByProvider.get(usageProvider) ?? [];
    list.push({
      ownerId: provider.instanceId,
      sourcePaths: unionSourcePaths(instanceIds, instanceSourcePaths),
      providerFingerprint: provider.usageLimits?.credentialFingerprint?.trim() || undefined,
      slotFingerprints,
    });
    ownersByProvider.set(usageProvider, list);
  }

  const slotKeysShareTranscriptPrefix = (left: string, right: string): boolean =>
    left === right || left.startsWith(`${right}:`) || right.startsWith(`${left}:`);

  const hasAmbiguousSiblingSlot = (
    slots: ReadonlyArray<NonNullable<ServerProvider["usageSlots"]>[number]>,
    index: number,
    accountKey: string,
    credentialFingerprint: string | undefined,
  ): boolean => {
    for (let otherIndex = 0; otherIndex < slots.length; otherIndex += 1) {
      if (otherIndex === index) continue;
      const other = slots[otherIndex]!;
      if (!slotKeysShareTranscriptPrefix(accountKey, other.accountKey)) continue;
      const otherFingerprint =
        other.usageLimits.credentialFingerprint?.trim() || other.account?.trim() || undefined;
      if (
        credentialFingerprint !== undefined &&
        credentialFingerprint.length > 0 &&
        otherFingerprint === credentialFingerprint
      ) {
        continue;
      }
      return true;
    }
    return false;
  };

  const sharesSourceWithOtherAccount = (
    usageProvider: UsageProviderKind,
    ownerIds: string | ReadonlySet<string>,
    accountKey: string | null,
    credentialFingerprint: string | undefined,
    sourcePaths: ReadonlySet<string> | undefined,
  ): boolean => {
    const owners = ownersByProvider.get(usageProvider) ?? [];
    for (const other of owners) {
      if (typeof ownerIds === "string" ? other.ownerId === ownerIds : ownerIds.has(other.ownerId)) {
        continue;
      }
      if (!sourcePathsOverlap(sourcePaths, other.sourcePaths)) continue;
      if (accountKey !== null) {
        const matchingFingerprints = [...other.slotFingerprints.entries()]
          .filter(([otherKey]) => slotKeysShareTranscriptPrefix(accountKey, otherKey))
          .map(([, fp]) => fp);
        if (
          credentialFingerprint !== undefined &&
          credentialFingerprint.length > 0 &&
          matchingFingerprints.length > 0 &&
          matchingFingerprints.every((fp) => fp === credentialFingerprint)
        ) {
          continue;
        }
        return true;
      }
      if (
        credentialFingerprint !== undefined &&
        credentialFingerprint.length > 0 &&
        other.providerFingerprint === credentialFingerprint
      ) {
        continue;
      }
      return true;
    }
    return false;
  };

  for (const provider of providers) {
    if (provider.status === "disabled" || provider.enabled === false) continue;
    const usageProvider = usageReaders.get(provider.driver)?.provider;
    if (usageProvider === undefined) continue;
    const instanceIds = [provider.instanceId, ...(provider.formerInstanceIds ?? [])];
    const sourcePaths = unionSourcePaths(instanceIds, instanceSourcePaths);
    const push = (
      accountKey: string | null,
      label: string,
      window: ServerProviderUsageWindow,
      extra?: {
        readonly credentialFingerprint?: string;
        readonly extraBucketProviders?: readonly UsageProviderKind[];
        readonly extraSourcePaths?: ReadonlySet<string>;
        readonly antigravityFamily?: AntigravityWindowFamily;
        readonly siblingAntigravityFamilies?: ReadonlySet<AntigravityWindowFamily>;
      },
    ) => {
      const credentialFingerprint = extra?.credentialFingerprint?.trim() || undefined;
      if (
        sharesSourceWithOtherAccount(
          usageProvider,
          provider.instanceId,
          accountKey,
          credentialFingerprint,
          sourcePaths,
        )
      ) {
        return;
      }
      const sinceMs = weeklyWindowStart(window, nowMs);
      for (const instanceId of instanceIds) {
        windows.push({
          instanceId,
          ownerInstanceId: provider.instanceId,
          provider: usageProvider,
          accountKey,
          ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
          ...(sourcePaths === undefined ? {} : { sourcePaths }),
          ...(extra?.extraBucketProviders === undefined
            ? {}
            : { extraBucketProviders: extra.extraBucketProviders }),
          ...(extra?.extraSourcePaths === undefined
            ? {}
            : { extraSourcePaths: extra.extraSourcePaths }),
          ...(extra?.antigravityFamily === undefined
            ? {}
            : { antigravityFamily: extra.antigravityFamily }),
          ...(extra?.siblingAntigravityFamilies === undefined
            ? {}
            : { siblingAntigravityFamilies: extra.siblingAntigravityFamilies }),
          label,
          usedPercent: window.usedPercent,
          sinceMs,
        });
      }
    };
    const pushAntigravityEntries = (
      accountKey: string | null,
      baseLabel: string,
      entries: ReadonlyArray<{
        readonly window: ServerProviderUsageWindow;
        readonly family: AntigravityWindowFamily | null;
      }>,
      extra?: {
        readonly credentialFingerprint?: string;
        readonly extraBucketProviders?: readonly UsageProviderKind[];
        readonly extraSourcePaths?: ReadonlySet<string>;
      },
    ) => {
      const siblingFamilies = new Set<AntigravityWindowFamily>();
      for (const entry of entries) {
        if (entry.family !== null) siblingFamilies.add(entry.family);
      }
      for (const { window, family } of entries) {
        const label =
          family === null ? baseLabel : `${baseLabel} · ${antigravityFamilyLabel(family)}`;
        push(accountKey, label, window, {
          ...extra,
          ...(family === null
            ? {}
            : { antigravityFamily: family, siblingAntigravityFamilies: siblingFamilies }),
        });
      }
    };
    const slots = provider.usageSlots ?? [];
    if (slots.length > 0) {
      // Slot labels carry account ids; use the Usage left card's short name unless two collide.
      const shortNames = slots.map((slot) => slotQuotaLabel(slot.accountKey));
      slots.forEach((slot, index) => {
        if (slot.metered === true) return;
        const short = shortNames[index] ?? slot.accountKey;
        const unique = shortNames.filter((name) => name === short).length === 1;
        const baseLabel = unique ? short : slot.accountKey;
        const explicitFingerprint = slot.usageLimits.credentialFingerprint?.trim() || undefined;
        const slotFingerprint = explicitFingerprint ?? (slot.account?.trim() || undefined);
        // Pi transcripts only record the base provider key (e.g. "antigravity"), never ":<id>".
        if (hasAmbiguousSiblingSlot(slots, index, slot.accountKey, slotFingerprint)) return;
        if (slot.accountKey === "antigravity" || slot.accountKey.startsWith("antigravity-")) {
          const matchedNative =
            provider.driver === "pi"
              ? matchNativeAntigravityByFingerprint(
                  providers,
                  explicitFingerprint,
                  instanceSourcePaths,
                )
              : null;
          if (
            matchedNative !== null &&
            sharesSourceWithOtherAccount(
              "antigravity",
              matchedNative.ownerIds,
              null,
              explicitFingerprint,
              matchedNative.sourcePaths,
            )
          ) {
            return;
          }
          const slotPicked = pickAntigravityWeeklyWindows(slot.usageLimits.windows);
          const entries = slotPicked.length > 0 ? slotPicked : (matchedNative?.entries ?? []);
          if (entries.length === 0) return;
          pushAntigravityEntries(slot.accountKey, baseLabel, entries, {
            ...(slotFingerprint === undefined ? {} : { credentialFingerprint: slotFingerprint }),
            ...(matchedNative === null
              ? {}
              : {
                  extraBucketProviders: ["antigravity"] as const,
                  ...(matchedNative.sourcePaths === undefined
                    ? {}
                    : { extraSourcePaths: matchedNative.sourcePaths }),
                }),
          });
          return;
        }
        const window = pickWeeklyWindow(slot.usageLimits.windows);
        if (window === null) return;
        push(
          slot.accountKey,
          baseLabel,
          window,
          slotFingerprint === undefined ? undefined : { credentialFingerprint: slotFingerprint },
        );
      });
      continue;
    }
    if (provider.usageLimits !== undefined) {
      const providerFingerprint = provider.usageLimits.credentialFingerprint;
      if (provider.driver === "antigravity") {
        const picked = pickAntigravityWeeklyWindows(provider.usageLimits.windows);
        pushAntigravityEntries(
          null,
          provider.displayName ?? provider.driver,
          picked,
          providerFingerprint === undefined
            ? undefined
            : { credentialFingerprint: providerFingerprint },
        );
      } else {
        const window = pickWeeklyWindow(provider.usageLimits.windows);
        if (window !== null) {
          push(
            null,
            provider.displayName ?? provider.driver,
            window,
            providerFingerprint === undefined
              ? undefined
              : { credentialFingerprint: providerFingerprint },
          );
        }
      }
    }
  }
  return windows;
}

/** Parent rows first, so a helper sharing the parent's transcript never takes it over. */
export function uniqueSessionRows<Row extends Pick<SessionRow, "thread_id" | "native_id">>(
  rows: ReadonlyArray<Row>,
  threadId: string,
): Row[] {
  const parentFirst = rows.toSorted(
    (a, b) => Number(b.thread_id === threadId) - Number(a.thread_id === threadId),
  );
  const unique = new Map<string, Row>();
  for (const row of parentFirst) {
    const key = row.native_id ?? row.thread_id;
    if (!unique.has(key)) unique.set(key, row);
  }
  return [...unique.values()];
}

function isoTime(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const usage = yield* UsageService.UsageService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  const readSessions = (threadId: ThreadId) =>
    sql<SessionRow>`
      WITH RECURSIVE descendants(id) AS (
        SELECT task.child_thread_id FROM orchestration_v2_projection_subagents task
        WHERE task.thread_id = ${threadId} AND task.child_thread_id IS NOT NULL
        UNION
        SELECT task.child_thread_id FROM orchestration_v2_projection_subagents task
        JOIN descendants d ON task.thread_id = d.id
        WHERE task.child_thread_id IS NOT NULL
      )
      SELECT thread_id, COALESCE(driver, provider) AS driver,
        COALESCE(provider_instance_id, provider) AS provider_instance_id,
        json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id
      FROM orchestration_v2_projection_provider_threads
      WHERE thread_id = ${threadId}
        OR thread_id IN (SELECT id FROM descendants WHERE id IS NOT ${threadId})`;

  const scanSession = Effect.fn("ThreadUsageService.scanSession")(function* (row: SessionRow) {
    const reader = usageReaders.get(row.driver);
    const file = row.native_id;
    // Only drivers whose native ref is the transcript file itself can be read without a scan.
    if (reader?.kind !== "transcripts" || file === null || !path.isAbsolute(file)) return null;
    const text = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => null));
    if (text === null) return null;
    const lines = text.split("\n");
    return row.driver === "pi"
      ? scanPiSession(lines)
      : scanTranscript(lines, reader.format as TranscriptUsageFormat<unknown>);
  });

  const readSummary = (input: UsageSummaryInput, timeoutMs: number) =>
    timeoutMs <= 0
      ? Effect.succeed(null)
      : usage.readQuotaSummary(input).pipe(
          Effect.timeoutOption(timeoutMs),
          Effect.orElseSucceed(() => Option.none()),
          Effect.map((summary) => (Option.isSome(summary) ? summary.value : null)),
        );

  /** Hourly buckets for windows that began within the last day, daily ones for the rest. */
  const readAccountBuckets = Effect.fn("ThreadUsageService.readAccountBuckets")(function* (
    windows: ReadonlyArray<WeeklyQuotaWindow>,
    nowMs: number,
  ) {
    const hourlyWindows = windows.filter((window) => usesHourlyBuckets(window.sinceMs, nowMs));
    const dailyWindows = windows.filter((window) => !usesHourlyBuckets(window.sinceMs, nowMs));
    const untilDay = UsageDay.make(utcDay(nowMs));
    const hourlyFrom =
      hourlyWindows.length === 0
        ? nowMs
        : floorToHour(Math.min(...hourlyWindows.map((window) => window.sinceMs)));
    const hourlyUntil = quantizeHourlyUntil(nowMs, hourlyFrom);
    const deadlineMs = (yield* Clock.currentTimeMillis) + SUMMARY_TIMEOUT_MS;
    const remainingMs = () =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, deadlineMs - now)));
    // Run fresh scans (never provisional) under one shared timeout budget, wider window first.
    const daySummary =
      dailyWindows.length === 0
        ? null
        : yield* readSummary(
            {
              sinceDay: UsageDay.make(
                utcDay(Math.min(...dailyWindows.map((window) => window.sinceMs))),
              ),
              untilDay,
              timeZone: "UTC",
            },
            yield* remainingMs(),
          );
    const hourSummary =
      hourlyWindows.length === 0 || hourlyFrom >= hourlyUntil
        ? null
        : yield* readSummary(
            {
              sinceDay: UsageDay.make(utcDay(hourlyFrom)),
              untilDay: UsageDay.make(utcDay(hourlyUntil)),
              timeZone: "UTC",
              resolution: "hour",
              sinceTime: isoTime(hourlyFrom),
              untilTime: isoTime(hourlyUntil),
            },
            yield* remainingMs(),
          );
    const availableWindows = [
      ...(hourSummary === null
        ? []
        : hourlyWindows.filter(
            (window) => !hasIncompleteRelevantSource(window, hourSummary.sources),
          )),
      ...(daySummary === null
        ? []
        : dailyWindows.filter(
            (window) => !hasIncompleteRelevantSource(window, daySummary.sources),
          )),
    ];
    return {
      availableWindows,
      buckets: [...(hourSummary?.buckets ?? []), ...(daySummary?.buckets ?? [])],
    };
  });

  const readThreadUsage = Effect.fn("ThreadUsageService.readThreadUsage")(function* (
    threadId: ThreadId,
    options?: ReadThreadUsageOptions,
  ) {
    const includeQuotas = options?.includeQuotas === true;
    const nowMs = yield* Clock.currentTimeMillis;
    const rows = yield* readSessions(threadId).pipe(Effect.orElseSucceed(() => []));
    // Follow-ups reuse a helper's thread, and a thread can keep several provider rows for one file.
    const uniqueRows = uniqueSessionRows(rows, threadId);
    const [scans, tables, providers, instanceSourcePaths] = yield* Effect.all(
      [
        Effect.forEach(uniqueRows, scanSession, { concurrency: TRANSCRIPT_READ_CONCURRENCY }),
        usage.readRateTables,
        includeQuotas ? providerRegistry.getProviders : Effect.succeed([]),
        includeQuotas ? usage.readInstanceSourcePaths : Effect.succeed(new Map()),
      ],
      { concurrency: "unbounded" },
    );

    const sessions: Array<{ row: SessionRow; scan: TranscriptScan }> = [];
    uniqueRows.forEach((row, index) => {
      const scan = scans[index];
      if (scan !== null && scan !== undefined) sessions.push({ row, scan });
    });
    const priced = dedupeRecords(
      sessions.map(({ scan }) => scan.records.map((record) => priceThreadRecord(tables, record))),
    );
    const sessionRecords: SessionRecords[] = sessions.map(({ row }, index) => ({
      instanceId: row.provider_instance_id,
      role: row.thread_id === threadId ? "thread" : "helper",
      records: priced[index] ?? [],
    }));
    const threadRecords = sessionRecords.flatMap((s) => (s.role === "thread" ? s.records : []));
    const helperRecords = sessionRecords.flatMap((s) => (s.role === "helper" ? s.records : []));
    const helperThreads = new Set(
      sessions.flatMap(({ row }, index) =>
        row.thread_id !== threadId && (priced[index]?.length ?? 0) > 0 ? [row.thread_id] : [],
      ),
    );

    const own = sessions.filter(({ row }) => row.thread_id === threadId).map(({ scan }) => scan);
    const compactor = own.findLast((scan) => scan.compactor !== null)?.compactor ?? null;
    const allOwnTurns = own
      .flatMap((scan) => scan.turns)
      .map((turn, idx) => ({
        ...turn,
        index: idx + 1,
      }));

    const windows = includeQuotas ? quotaWindows(providers, nowMs, instanceSourcePaths) : [];
    const matchedWindows = matchingQuotaWindows(sessionRecords, windows);
    const quotas = yield* matchedWindows.length === 0
      ? Effect.succeed([])
      : readAccountBuckets(matchedWindows, nowMs).pipe(
          Effect.map(({ availableWindows, buckets }) =>
            availableWindows.length === 0
              ? []
              : estimateWeeklyQuotas({
                  sessions: sessionRecords,
                  windows: availableWindows,
                  accountBuckets: buckets,
                  nowMs,
                }),
          ),
        );

    return {
      threadId,
      readAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      thread: sumBucket(threadRecords),
      helpers: sumBucket(helperRecords),
      helperCount: helperThreads.size,
      compaction: {
        compactor,
        count: own.reduce((sum, scan) => sum + scan.compactions, 0),
      },
      recall: {
        calls: own.reduce((sum, scan) => sum + scan.recallCalls, 0),
        errors: own.reduce((sum, scan) => sum + scan.recallErrors, 0),
      },
      quotas,
      turns: downsampleTurns(allOwnTurns),
      turnCount: allOwnTurns.length,
    } satisfies ThreadUsageStats;
  });

  return ThreadUsageService.of({ readThreadUsage });
});

export const layer = Layer.effect(ThreadUsageService, make);
