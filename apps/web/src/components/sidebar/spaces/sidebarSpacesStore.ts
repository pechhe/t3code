import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../../lib/storage";
import {
  disableSpaceConfig,
  enableSpaceConfig,
  forgetRememberedThread,
  recordSettlementOutcome,
  spaceMemoryKey,
  type SidebarSpaceConfig,
  type SidebarSpaceConfigs,
  type SidebarSpaceKey,
  type SpaceRouteMemory,
  type UnappliedCheckout,
} from "./sidebarSpaces.logic";

/**
 * Client-local Separate space state (fork: `sidebar-separate-spaces`), keyed by logical project
 * key like project themes. Each device chooses its own spaces; nothing reaches the server.
 */
interface SidebarSpacesState {
  readonly configs: SidebarSpaceConfigs;
  /** The space last shown, for routes that name no thread or draft. */
  readonly selectedSpace: SidebarSpaceKey;
  /** By `spaceMemoryKey`: the thread or draft each space last showed. */
  readonly memory: Readonly<Record<string, SpaceRouteMemory>>;
  /** By `spaceMemoryKey`: when the user last opened each space, to clear woke signals. */
  readonly visitedAt: Readonly<Record<string, string>>;
}

interface SidebarSpacesActions {
  readonly setSpaceEnabled: (projectKey: string, enabled: boolean) => void;
  readonly setHideGitControls: (projectKey: string, hide: boolean) => void;
  readonly recordSettlementOutcome: (
    projectKey: string,
    outcome: Parameters<typeof recordSettlementOutcome>[1],
  ) => void;
  readonly selectSpace: (space: SidebarSpaceKey) => void;
  readonly rememberRoute: (space: SidebarSpaceKey, memory: SpaceRouteMemory) => void;
  /** Forgets a thread confirmed missing; returns the spaces that remembered it. */
  readonly forgetRememberedThread: (ref: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => SidebarSpaceKey[];
  readonly visitSpace: (space: SidebarSpaceKey, at: string) => void;
}

const INITIAL_STATE: SidebarSpacesState = {
  configs: {},
  selectedSpace: null,
  memory: {},
  visitedAt: {},
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const UNAPPLIED_REASONS: ReadonlySet<unknown> = new Set(["disconnected", "unwritable", "failed"]);

function sanitizeUnapplied(value: unknown): UnappliedCheckout[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): UnappliedCheckout[] =>
    isRecord(entry) &&
    typeof entry.environmentId === "string" &&
    typeof entry.label === "string" &&
    UNAPPLIED_REASONS.has(entry.reason)
      ? [
          {
            environmentId: entry.environmentId,
            label: entry.label,
            reason: entry.reason as UnappliedCheckout["reason"],
          },
        ]
      : [],
  );
}

function sanitizeConfigs(value: unknown): SidebarSpaceConfigs {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, config]): [string, SidebarSpaceConfig][] => {
      if (
        !isRecord(config) ||
        typeof config.enabled !== "boolean" ||
        typeof config.hideGitControls !== "boolean"
      ) {
        return [];
      }
      const applied = config.settlementAppliedEnvironmentIds;
      return [
        [
          key,
          {
            enabled: config.enabled,
            hideGitControls: config.hideGitControls,
            settlementAppliedEnvironmentIds: Array.isArray(applied)
              ? applied.filter((id): id is string => typeof id === "string")
              : [],
            settlementUnapplied: sanitizeUnapplied(config.settlementUnapplied),
            // Earlier builds wrote the defaults once without naming machines.
            ...(config.settlementDefaultsApplied === true && !Array.isArray(applied)
              ? { settlementDefaultsApplied: true as const }
              : {}),
          },
        ],
      ];
    }),
  );
}

function sanitizeMemory(value: unknown): Record<string, SpaceRouteMemory> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]): [string, SpaceRouteMemory][] => {
      if (!isRecord(entry)) return [];
      if (
        entry.kind === "thread" &&
        typeof entry.environmentId === "string" &&
        typeof entry.threadId === "string"
      ) {
        return [
          [
            key,
            {
              kind: "thread",
              environmentId: entry.environmentId,
              threadId: entry.threadId,
              ...(typeof entry.projectId === "string" ? { projectId: entry.projectId } : {}),
            },
          ],
        ];
      }
      if (entry.kind === "draft" && typeof entry.draftId === "string") {
        return [[key, { kind: "draft", draftId: entry.draftId }]];
      }
      return [];
    }),
  );
}

function sanitizeVisits(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, at]) => (typeof at === "string" ? [[key, at]] : [])),
  );
}

export function sanitizeSidebarSpacesState(value: unknown): SidebarSpacesState {
  if (!isRecord(value)) return INITIAL_STATE;
  return {
    configs: sanitizeConfigs(value.configs),
    selectedSpace: typeof value.selectedSpace === "string" ? value.selectedSpace : null,
    memory: sanitizeMemory(value.memory),
    visitedAt: sanitizeVisits(value.visitedAt),
  };
}

function sameMemory(left: SpaceRouteMemory | undefined, right: SpaceRouteMemory): boolean {
  if (left === undefined || left.kind !== right.kind) return false;
  return left.kind === "draft"
    ? right.kind === "draft" && left.draftId === right.draftId
    : right.kind === "thread" &&
        left.environmentId === right.environmentId &&
        left.threadId === right.threadId &&
        left.projectId === right.projectId;
}

export const useSidebarSpacesStore = create<SidebarSpacesState & SidebarSpacesActions>()(
  persist(
    (set, get) => ({
      ...INITIAL_STATE,
      setSpaceEnabled: (projectKey, enabled) =>
        set((state) => {
          const previous = state.configs[projectKey];
          return {
            configs: {
              ...state.configs,
              [projectKey]: enabled ? enableSpaceConfig(previous) : disableSpaceConfig(previous),
            },
          };
        }),
      setHideGitControls: (projectKey, hide) =>
        set((state) => ({
          configs: {
            ...state.configs,
            [projectKey]: {
              ...(state.configs[projectKey] ?? disableSpaceConfig(undefined)),
              hideGitControls: hide,
            },
          },
        })),
      recordSettlementOutcome: (projectKey, outcome) =>
        set((state) => {
          const config = state.configs[projectKey];
          if (config === undefined) return state;
          return {
            configs: {
              ...state.configs,
              [projectKey]: recordSettlementOutcome(config, outcome),
            },
          };
        }),
      selectSpace: (space) =>
        set((state) => (state.selectedSpace === space ? state : { selectedSpace: space })),
      rememberRoute: (space, memory) =>
        set((state) => {
          const key = spaceMemoryKey(space);
          return sameMemory(state.memory[key], memory)
            ? state
            : { memory: { ...state.memory, [key]: memory } };
        }),
      forgetRememberedThread: (ref) => {
        const { memory, spaces } = forgetRememberedThread(get().memory, ref);
        if (spaces.length > 0) set({ memory });
        return spaces;
      },
      visitSpace: (space, at) =>
        set((state) => ({ visitedAt: { ...state.visitedAt, [spaceMemoryKey(space)]: at } })),
    }),
    {
      name: "t3code:sidebar-spaces:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      version: 1,
      partialize: ({ configs, selectedSpace, memory, visitedAt }) => ({
        configs,
        selectedSpace,
        memory,
        visitedAt,
      }),
      merge: (persisted, current) => ({ ...current, ...sanitizeSidebarSpacesState(persisted) }),
    },
  ),
);

export const selectSpaceConfigs = (state: SidebarSpacesState) => state.configs;
