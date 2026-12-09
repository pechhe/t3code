import type { ProviderDriverKind } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";

import type * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

/** Something the provider's update command also brings current, such as a Pi package. */
export interface ProviderComponentUpdate {
  readonly name: string;
  readonly currentVersion: string;
  readonly latestVersion: string;
  /** What changed between the two versions, from the package's changelog. */
  readonly notes?: string | null;
}

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
  /** undefined defers to npm; null means the installer could not determine the latest version. */
  readonly latestVersion?: string | null;
  /**
   * Deferred until update checks are enabled; `null` falls back to
   * `latestVersion`, then npm.
   */
  readonly lookupLatestVersion?: Effect.Effect<string | null>;
  /** Separates installer release channels that share an update command. */
  readonly latestVersionCacheKey?: string;
  /** Fail closed when the live version lookup cannot verify what an unpinned updater would install. */
  readonly requireVerifiedLatestVersion?: boolean;
  readonly compareVersions?: (current: string, latest: string) => number;
  /** Resolved executable path for advisories when no update command is proven. */
  readonly installPath?: string;
  /** Displayed for manual updates; never executed by T3 Code. */
  readonly manualCommand?: string;
  /**
   * The version the update command manages, when the CLI reports another (Pi-Bolt wraps Pi).
   * Its releases are not the runtime's, so compatibility policy never rates them.
   */
  readonly installedVersion?: string | null;
  /** Latest-version cache keys the component lookup reads, dropped with the provider's own. */
  readonly componentCacheKeys?: ReadonlyArray<string>;
  /**
   * Components behind their latest release; any makes the provider `behind_latest`. `null` means
   * a component could not be checked, so with nothing found behind the advisory stays `unknown`.
   */
  readonly lookupComponentUpdates?: Effect.Effect<
    ReadonlyArray<ProviderComponentUpdate> | null,
    never,
    HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
  >;
  /** Updates a runtime T3 Code installed itself, used when there is no `update` command. */
  readonly managedUpdate?: ProviderMaintenanceManagedAction;
}

export interface ProviderMaintenanceManagedAction {
  readonly lockKey: string;
  /** Completes once the new runtime is installed. `onProgress` takes each step's status line. */
  readonly run: (
    onProgress: (message: string) => Effect.Effect<void>,
  ) => Effect.Effect<void, Error>;
}

export interface ProviderMaintenanceCommandStep {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
}

export interface ProviderMaintenanceCommandAction extends ProviderMaintenanceCommandStep {
  readonly command: string;
  readonly lockKey: string;
  /** The provider's environment, including its PATH and custom home. */
  readonly env?: NodeJS.ProcessEnv;
  /** Run in order once the command succeeds, with the same environment. */
  readonly followUps?: ReadonlyArray<ProviderMaintenanceCommandStep>;
}
