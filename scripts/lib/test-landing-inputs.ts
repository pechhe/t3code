// What the import graph cannot see between workspaces and tests; see the landing gate in
// scripts/test-landing.ts. test-landing.test.ts fails when either table falls behind the code.
// @effect-diagnostics nodeBuiltinImport:off - Reads the fork's touchpoint manifest for its rule.
import * as NodeFS from "node:fs";

/**
 * Workspace edges the manifests do not declare: one imports the other by relative path.
 * test-landing.test.ts fails on a new undeclared edge.
 */
export const EXTRA_EDGES: ReadonlyArray<readonly [from: string, to: string]> = [
  ["apps/desktop", "scripts"],
  ["apps/mobile", "scripts"],
  ["apps/mobile-nitro", "apps/mobile"],
  ["apps/server", "packages/client-runtime"],
  ["apps/server", "scripts"],
  ["evals", "apps/server"],
  ["evals", "packages/client-runtime"],
  ["evals", "packages/provider-opencode"],
  ["evals", "packages/provider-testing"],
  ["oxlint-plugin-t3code", "packages/client-runtime"],
  ["oxlint-plugin-t3code", "packages/shared"],
  ["packages/provider-pi", "packages/client-runtime"],
];

/**
 * Manifest dependencies the code never imports (the server bundles the built web app), so a
 * change in `to` reaches no test in `from`. test-landing.test.ts fails if `from` starts importing it.
 */
export const BUILD_ONLY_EDGES: ReadonlyArray<readonly [from: string, to: string]> = [
  ["apps/server", "apps/web"],
];

/**
 * Tests that read every test file in the repository to check these tables. A candidate that adds,
 * removes or renames a test file always runs them, and the budget never defers them.
 */
export const INVARIANT_GUARDS: ReadonlyArray<string> = ["scripts/test-landing.test.ts"];

export interface InputRule {
  readonly when: RegExp;
  /** Tests, or the modules the import graph leads to them from, that read what `when` matches. */
  readonly select?: ReadonlyArray<string>;
  /** Workspaces whose complete suite reads what `when` matches. */
  readonly workspaces?: ReadonlyArray<string>;
  readonly reason: string;
}

const serverTest = (...names: ReadonlyArray<string>) =>
  names.map((name) => `apps/server/src/${name}`);
// Tests that spawn `apps/server/src/bin.ts`, or a fixture that imports server and package source.
// The spawned program's imports are invisible to the importing test's graph.
const SOURCE_SPAWNERS = [
  ...serverTest(
    "outboundHttp.test.ts",
    "processRunner.test.ts",
    // Spawns apps/server/src/bin.ts to check the entrypoint matches through symlinks.
    "entrypoint.test.ts",
    // Spawns apps/server/src/bin.ts to drive the managed runtime's CLI.
    "provider/CodexManagedRuntime.test.ts",
    // Spawns apps/server/src/bin.ts to run `t3 triage`.
    "cli/triage.test.ts",
    // Spawns apps/server/src/bin.ts for the __cursor-sdk-worker fast path.
    "provider/ProviderOrchestrationAdapterInfrastructure.test.ts",
  ),
];
// The ratchet measures every upstream test file and the source hotspots its manifest lists.
const TOUCHPOINT_SOURCES = (
  JSON.parse(
    NodeFS.readFileSync(new URL("../../fork/upstream-touchpoints.json", import.meta.url), "utf8"),
  ) as { readonly files: ReadonlyArray<{ readonly path: string }> }
).files.map((entry) => entry.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
const FIXTURE_DIRECTORY_READERS = serverTest(
  "provider/ProviderInstanceRegistry.test.ts",
  "provider/ClaudeCapabilitiesProbe.test.ts",
  "textGeneration/ClaudeTextGeneration.test.ts",
  "vcs/GitVcsDriverCore.test.ts",
  "provider/CodexCliAuth.test.ts",
);
const REPLAY_TRANSCRIPT_READERS = [
  "apps/server/src/orchestration-v2/testkit/fixtures/index.ts",
  ...serverTest(
    "mcp/OrchestratorMcpToolkit.integration.test.ts",
    "orchestration-v2/Adapters/KiroAdapterV2.test.ts",
    "orchestration-v2/OpenCode2OrchestratorV2.integration.test.ts",
    "orchestration-v2/testkit/AcpRegistryReplayFixtures.integration.test.ts",
    "orchestration-v2/testkit/ClaudeReplayFixtures1.integration.test.ts",
    "orchestration-v2/testkit/ClaudeReplayFixtures2.integration.test.ts",
    "orchestration-v2/testkit/ClaudeReplayFixtures3.integration.test.ts",
    "orchestration-v2/testkit/ClaudeReplayFixtures4.integration.test.ts",
    "orchestration-v2/testkit/ClaudeReplayFixtures5.integration.test.ts",
    "orchestration-v2/testkit/ClaudeReplayFixtures6.integration.test.ts",
    "orchestration-v2/testkit/CodexReplayFixtures.integration.test.ts",
    "orchestration-v2/testkit/CursorReplayFixtures.integration.test.ts",
    "orchestration-v2/testkit/OrchestratorReplayRecovery.integration.test.ts",
    "orchestration-v2/testkit/OrchestratorReplayRestartBackgroundNote.integration.test.ts",
    "orchestration-v2/testkit/ThreadFork.integration.test.ts",
    "orchestration-v2/testkit/ThreadMergeBack.integration.test.ts",
    "provider/OpenCode2Client.events.test.ts",
  ),
];
const ACP_AGENT_SPAWNERS = [
  // The testkits spawn acp-replay-agent.ts; the tests that import them are found from here.
  ...serverTest(
    "orchestration-v2/Adapters/AcpRegistryAdapterV2.testkit.ts",
    "orchestration-v2/Adapters/AcpAdapterV2.test.ts",
    "orchestration-v2/Adapters/AcpAdapterV2.fork.test.ts",
    "orchestration-v2/Adapters/AcpRegistryAdapterV2.test.ts",
    "orchestration-v2/Adapters/AntigravityAdapterV2.test.ts",
    "orchestration-v2/Adapters/AntigravityAdapterV2.fork.test.ts",
    "orchestration-v2/Adapters/FxAdapterV2.test.ts",
    "orchestration-v2/Adapters/KiroAdapterV2.test.ts",
    "provider/AcpRegistryProbe.test.ts",
    "provider/Drivers/AntigravityDriver.test.ts",
    "provider/Drivers/AntigravityRuntimeHealth.test.ts",
    "provider/acp/AcpJsonRpcConnection.test.ts",
    "provider/acp/AcpSessionRuntime.processTree.test.ts",
    // Spawns scripts/acp-mock-agent.ts as the rebound workspace's agent.
    "orchestration-v2/WorkspaceRebind.integration.test.ts",
  ),
];

export const INPUT_RULES: ReadonlyArray<InputRule> = [
  {
    when: /^apps\/web\/src\/.*\.(?:tsx?|css)$/,
    select: ["apps/web/src/themeCssHooks.test.ts"],
    reason: "test scans the web source tree for theme CSS hooks",
  },
  {
    when: /^apps\/mobile\/modules\/t3-highlights\/(?:cpp|tests)\//,
    select: ["apps/mobile/modules/t3-highlights/tests/utf16-to-utf8.test.ts"],
    reason: "run.sh compiles the highlights C++ sources from disk",
  },
  {
    when: /^apps\/server\/src\/speech\/catalog\.json$/,
    select: ["apps/server/scripts/speech-catalog.test.ts"],
    reason: "test compares the committed speech catalogue with a fresh render",
  },
  {
    when: /^apps\/desktop\/src\/(?:preview-pick-preload\.ts|preview\/)/,
    select: ["apps/desktop/scripts/preview-preload-bundle.test.mjs"],
    reason: "test bundles the pick preload from disk with the desktop pack config",
  },
  {
    when: /^evals\/pr-content\//,
    select: ["evals/pr-content/run.test.ts"],
    reason: "test spawns run.ts from disk",
  },
  {
    when: /^(?:apps\/server\/package\.json|packages\/[^/]+\/)/,
    select: ["apps/server/scripts/dev-watch.test.ts"],
    reason: "dev watcher reads its command and workspace source directories from disk",
  },
  {
    when: /^(?:apps\/server\/(?:src|scripts)\/|packages\/[^/]+\/src\/)/,
    select: SOURCE_SPAWNERS,
    reason: "source spawned in a child process",
  },
  {
    when: /^(?:apps|packages|scripts|fork)\/|^AGENTS\.md$/,
    select: ["scripts/legacy-name-allowlist.test.ts"],
    reason: "test greps every tracked file for the legacy product name outside its allowlist",
  },
  {
    when: new RegExp(
      `^fork/upstream-(?:test-touchpoints|touchpoints|receipt)\\.json$|^(?!\\.repos/|apps/mobile/).*(?<!\\.fork)\\.test\\.tsx?$|^(?:${TOUCHPOINT_SOURCES.join("|")})$`,
    ),
    select: ["scripts/fork-touchpoint-ratchet.test.ts"],
    reason: "test enforces ratcheted fork diff ceilings on upstream hotspot and test files",
  },
  {
    when: /^apps\/server\/scripts\//,
    select: ACP_AGENT_SPAWNERS,
    reason: "ACP mock and replay agents spawned in a child process",
  },
  {
    when: /^apps\/server\/src\/orchestration-v2\/testkit\/fixtures\//,
    select: REPLAY_TRANSCRIPT_READERS,
    reason: "replay transcripts read from disk",
  },
  {
    when: /^apps\/server\/src\/(?:provider|textGeneration|vcs|git|preview)\/(?:testing|testFixtures)\//,
    select: FIXTURE_DIRECTORY_READERS,
    reason: "fixture programs spawned from disk",
  },
  {
    when: /^infra\/relay\/migrations\//,
    select: ["infra/relay/src/environments/EnvironmentLinks.test.ts"],
    reason: "test applies the relay's Postgres migrations from disk",
  },
  {
    when: /^packaging\/aur\//,
    select: ["scripts/aur-release.test.ts"],
    reason: "test runs the AUR packaging files copied from disk",
  },
  {
    when: /^\.github\/triage\//,
    select: serverTest("triage/triagePrompt.test.ts"),
    reason: "the bundled playbook must equal the repository copy",
  },
  {
    when: /^(?:apps\/server\/src\/persistence\/Migrations\/|fork\/migrations\.lock$)/,
    select: [
      "apps/server/src/persistence/Migrations.test.ts",
      "apps/server/src/persistence/PeachMigrations.fork.test.ts",
    ],
    reason: "migration tests read file names, bodies and the shipped history lock from disk",
  },
  {
    when: /^apps\/server\/src\/resourceTelemetry\/DesktopTelemetryReceiver\.ts$/,
    select: ["apps/server/src/resourceTelemetry/DesktopTelemetryReceiver.test.ts"],
    reason: "the child process imports the module from disk",
  },
  {
    when: /^apps\/mobile\/src\/features\/layout\/AdaptiveWorkspaceLayout\.tsx$/,
    select: ["apps/mobile/src/features/threads/thread-inspector-navigation.test.tsx"],
    reason: "test compiles the layout with Babel from disk",
  },
  {
    when: /^apps\/web\/test\/fixtures\/disk-images\//,
    select: ["apps/web/src/components/files/diskImage.test.ts"],
    reason: "test reads the disk image fixture from disk",
  },
  {
    when: /^infra\/relay\/migrations\/postgres\//,
    select: ["infra/relay/src/environments/ManagedTunnelLimits.test.ts"],
    reason: "test applies the Postgres migrations from disk",
  },
  {
    when: /^(?:scripts\/check-changed(?:-command)?\.ts|\.github\/scripts\/ci-changes\.cjs)$/,
    select: ["scripts/check-changed.test.ts", "scripts/fork-reconcile.test.ts"],
    reason: "tests copy or spawn the checker and its CI entry from disk",
  },
  {
    when: /^scripts\/(?:fork-(?:reconcile|upstream-receipt)|lib\/fork-lockfile-audit)\.ts$/,
    select: ["scripts/check-changed.test.ts", "scripts/fork-reconcile.test.ts"],
    reason: "checker fixtures copy the fork CLIs and reconciliation tests spawn them",
  },
  {
    when: /^scripts\/(?:fork-(?:replay|reconcile|upstream-receipt)|lib\/fork-(?:removed-paths|lockfile-audit))\.ts$/,
    select: ["scripts/fork-replay.test.ts"],
    reason: "replay fixtures spawn the host and pin preparation modules copied from disk",
  },
  {
    when: /^scripts\/fork-upstream-receipt\.ts$/,
    select: ["scripts/fork-nightly.test.ts"],
    reason: "the build verifies receipts with an isolated single-file copy",
  },
  {
    when: /^scripts\/install\.(?:sh|ps1)$/,
    select: ["scripts/install.test.ts"],
    reason: "test runs the installer",
  },
  {
    when: /^scripts\/prepare-server-compile-cache\.cjs$/,
    select: ["scripts/lib/server-compile-cache.test.ts"],
    reason: "test requires the prepare script",
  },
  {
    when: /^docs\/user\/t3-connect-troubleshooting\.md$/,
    select: serverTest("cloud/ConnectReachability.test.ts"),
    reason: "test reads the troubleshooting guide",
  },
  {
    when: /^fork\/shipped-client\//,
    select: serverTest("shippedClientCompatibility.test.ts"),
    reason: "test reads the shipped client's settings schema",
  },
  {
    when: /^\.github\/workflows\/release\.yml$/,
    select: ["scripts/notify-discord-release.test.ts"],
    reason: "test reads the release workflow",
  },
  {
    when: /^apps\/server\/src\/device\/deviceToolVersions\.json$|^third-party-licenses\.config\.json$|^apps\/mobile\/modules\/t3-terminal\/Vendor\/libghostty\/VERSION$/,
    select: ["scripts/lib/third-party-licenses.test.ts", "evals/mcp-tool-use/devices.test.ts"],
    reason: "test reads the license inputs from disk",
  },
  {
    when: /^evals\/mcp-tool-use\/templates\//,
    select: ["evals/mcp-tool-use/devices.test.ts"],
    reason: "device templates read from disk",
  },
  {
    when: /^evals\/mcp-tool-use\/cases\//,
    select: ["evals/mcp-tool-use/run.test.ts"],
    reason: "eval cases read from disk",
  },
  {
    when: /^scripts\/npm-launcher\//,
    select: ["scripts/build-npm-launcher.test.ts"],
    reason: "launcher files are copied and run by the test",
  },
  {
    when: /^scripts\/fork-(?:nightly|reconcile-fixtures)\.sh$/,
    select: ["scripts/fork-nightly.test.ts"],
    reason: "test runs the script",
  },
  {
    when: /^apps\/mobile\/modules\/t3-highlights\/Vendor\/highlights\//,
    select: ["apps/mobile/scripts/generate-highlights.test.ts"],
    reason: "test reads the generated native highlights source from disk",
  },
  {
    when: /^scripts\/fork-vps-runtime\.sh$/,
    select: ["scripts/fork-vps-runtime.test.ts"],
    reason: "test runs the script",
  },
  {
    when: /^oxlint-plugin-t3code\//,
    workspaces: ["oxlint-plugin-t3code"],
    reason: "the rule tests lint with the plugin in a child process",
  },
  {
    when: /^packages\/effect-acp\/(?:src|test)\//,
    select: ["packages/effect-acp/src/client.test.ts", "packages/effect-acp/src/protocol.test.ts"],
    reason: "mock peer spawned in a child process",
  },
  {
    when: /^packages\/effect-codex-app-server\/(?:src|test)\//,
    select: [
      "apps/server/src/orchestration-v2/Adapters/CodexProcessGroup.test.ts",
      "packages/effect-codex-app-server/src/client.test.ts",
    ],
    reason: "mock peer spawned in a child process",
  },
  {
    when: /^packages\/provider-acp-registry\/src\/server\/testing\//,
    select: ["packages/provider-acp-registry/src/server/AcpRegistrySupport.test.ts"],
    reason: "fixture scripts run by the test",
  },
  {
    when: /^apps\/mobile\/(?:src|scripts)\//,
    select: [
      "apps/mobile/src/dependency-graph.test.ts",
      "apps/mobile/src/reactCompilerCoverage.test.ts",
    ],
    reason: "tests read every mobile source file",
  },
  {
    when: /^assets\//,
    select: ["apps/mobile/src/components/brandAssets.ts"],
    reason: "mobile requires brand images from assets/",
  },
  // Vitest's related-file graph drops `?raw` and `?inline` imports, so a file imported that way
  // reaches no test through it; test-landing.test.ts guards that every such import is mapped.
  {
    when: /^native\/libghostty-vt\/VERSION$/,
    select: ["apps/web/src/terminal/ghostty/runtimeAbi.test.ts"],
    reason: "imported with ?raw",
  },
  {
    when: /^native\/libghostty-vt\/include\/ghostty\/vt\/key\/event\.h$/,
    select: ["apps/web/src/terminal/ghostty/keyCodes.test.ts"],
    reason: "imported with ?raw",
  },
  {
    when: /^apps\/web\/src\/terminal\/ghostty\/vendor\//,
    select: [
      "apps/server/src/terminal/Manager.test.ts",
      "apps/web/src/terminal/ghostty/core.test.ts",
      "apps/web/src/terminal/ghostty/runtimeAbi.test.ts",
      "apps/web/src/terminal/ghostty/surface.test.ts",
    ],
    reason: "WebAssembly imported with ?inline, or read from disk",
  },
  {
    when: /^apps\/web\/(?:index\.html|public\/forkBootPalettes\.js)$/,
    select: ["apps/web/src/themeBoot.test.ts", "apps/web/src/themeBoot.fork.test.ts"],
    reason: "imported with ?raw",
  },
  {
    when: /^apps\/web\/(?:src\/|index\.html$|public\/)/,
    select: ["apps/web/src/bundledDev.test.ts", "apps/web/src/reactCompilerCoverage.test.ts"],
    reason: "tests bundle and compile the web sources from disk",
  },
  {
    when: /^apps\/desktop\/gnome-extension\//,
    select: [
      "apps/desktop/src/snapShot/GnomeCaptureSetup.test.ts",
      "scripts/build-desktop-artifact.test.ts",
    ],
    reason: "extension bundle read from disk or imported across workspaces",
  },
  {
    when: /^(?:native\/browser-secret\/|apps\/desktop\/scripts\/build-browser-secret\.mjs$)/,
    select: ["apps/desktop/scripts/browser-secret-native.test.mjs"],
    reason: "test compiles the native source with the build script",
  },
  {
    when: /^apps\/desktop\/(?:src|scripts)\//,
    select: ["apps/desktop/scripts/main-process-bundle.test.mjs"],
    reason: "test bundles desktop main-process sources from disk",
  },
  {
    when: /^infra\/task-cache\//,
    select: [
      "infra/task-cache/src/WriterRegistry.test.ts",
      "infra/task-cache/src/nativeHook.test.ts",
      "infra/task-cache/src/runHook.test.ts",
    ],
    reason: "the task cache's tests read its migrations, scripts and hooks from disk",
  },
];
