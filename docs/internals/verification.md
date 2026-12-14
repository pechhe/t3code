# Verification

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Gate selection

- `slipjay.json` names `t3peach` as integration branch and lists the required landing verification (the budgeted affected-test selector `node scripts/test-landing.ts` — which also checks changed-file workspace import edges, formatting, lint, i18n keys and dependent package typechecks — plus server, web and mobile typecheck, and the upstream receipt check `node scripts/fork-upstream-receipt.ts verify --landed origin/t3peach`), kept in SlipJay's settings through `slipjay policy set`, which also dropped the retired `parallelExecution` key; 4 spares declared; generated paths cover a `.t3` home's runtime state, pid files and logs at any depth, and evidence paths preserve its other subdirectories whole (per-item briefs, ADRs, drafts and the previews beside them, review output) plus `.plans`, so a landed workspace's scratch material never pins it; all integration publication goes through SlipJay.
- Restart executing tests via global Vite+ at engines.node; not plan or already pinned. Refuse wrong restart. Disable Vite warmup in test mode. One context validates globs before narrowing projects for standalone; restore before close. Test invalid files, explicit empty runs, late rejection including teardown (fail with report), mandatory changed tests, add/remove invariant checks and direct importers, deferred manifest in report.

Check: `viteConfig.test.ts`, `test-landing.test.ts`.

## Validation

- Knip keeps both existing passes and their full workspace scope; native build, preload and manual agent-policy tools have explicit entries rather than blanket ignores. `clean` removes only the existing generated dependency, build and Vite-cache paths, plus dependency trees for the scripts, infra and lint-plugin workspaces; it resolves patterns itself because the task runner does not expand shell globs. Cleanup stays tied to the script's checkout, refuses a root without its workspace manifest, unlinks dependency symlinks without removing their external targets, and preserves source, `.env` and `.t3` state. A clean locked reinstall replaces stale bins; a plain or forced relink alone need not prune unclaimed shims. Fork updater fixtures use event-driven filesystem waits and a controlled subprocess clock; the receipt gate preserves its plain-Node stdout/stderr and exit-code contract.
- Do not suppress export findings or add a compiler dependency solely to rewrite a generated shim. A filesystem wait registers before reading its condition and retains notifications until observed; no polling interval or test timeout substitutes for the event.
- Keep removed exports local unless required by supported callers. Do not conflate scripts/clean.ts with root clean.

Check: `clean.test.ts`, `wait-for-change.test.ts`.

## Replay sharding

- A driver's recorded replay fixtures register every fixture exactly once, with unchanged test names and assertions, however many files they span: the split is `<Stem><n>.integration.test.ts` (`ClaudeReplayFixtures1–6`, `GrokReplayFixtures1–2`, `OpenCodeReplayFixtures1–2`, single files elsewhere), each registering the fixtures whose index among its driver's fixtures leaves that file's group when divided by the driver's file count (`itRunsReplayFixtures(driver, run, group)`), so the union of a driver's files is the original set. `ProviderReplayFixtures.ts` owns the driver → `{ stem, files }` table and fails while loading if a fixture names a driver with no entry, a file asks for a group past its count, or the directory's `<stem><N>.integration.test.ts` names do not number exactly `files` files, so a missing test file fails at load time instead of silently skipping its fixtures. OpenCode's v1/v2 protocol choice lives in `OpenCodeReplayRuns.ts`, shared by both of its files. `migrate-dev-db.test.ts` runs the migration series once per file into a template database and copies it per fixture with `VACUUM INTO` before writing only that fixture's rows, so the dev-database behaviour each test asserts is unchanged.
- The landing selector's replay-transcript readers list names the six Claude files, so a changed transcript still selects every test that reads one.
- Fold upstream additions into split groups, including continuation refusal in Claude group 2 and disposable native-child checkpoints. Compare union of names and assertions, not just counts. Measure landing metrics over seven days; isolated timings under different loads are not calibrated speedups.

Check: `migrate-dev-db.test.ts`, `test-landing.test.ts`.

## Height contrast

- The tall message still measures above 100,000 pixels; it and the 80 collapsed messages remain in the same `getItemType` length bucket, so the tall measurement seeds the short rows' estimates. Keep the heavy rerender and the assertion that nested commits stay below 20. Shrink only redundant fixture text; never raise the timeout or weaken the layout guard.
- No active browser test. If authorised again, disabling the layout cap must expose React error 185. Require complete nightly audit and file duration on peach-box before claiming fixture savings.

## Web verification

- `apps/web` has no browser or render-scenario Vitest project and no Playwright browser download: `playwright-core` stays only as the engine the server, desktop and T3's own tooling drive. DOM-level component behaviour has no automated lane, and what can be tested moves to `*.logic.test.ts` beside the module.
- The server's own real-Chromium suites (the `apps/server/src/preview` page, managed-browser and proxy suites, and `apps/server/src/browserTasks`) keep their coverage by launching T3's pinned chrome-headless-shell from a stable per-machine cache (`~/.cache/t3code`, `apps/server/src/testUtils/pinnedBrowser.ts`), which installs once per machine and skips the suites when it cannot be installed. Upstream adds and edits web browser tests often, so every update removes them again: `fork/removed-upstream-paths.json` lists the paths, `node scripts/fork-reconcile.ts drop` deletes them from the working tree, and the landing gate refuses a candidate that still contains one.
- **Upstream workflows.** `apps/web/scripts/verify-built-boot.ts` imported `playwright` from `apps/web` and is gone; upstream's `.github/workflows/ci.yml` and `release.yml` still call it. They are left unedited so updates merge cleanly: the fork's GitHub Actions register only the PR Vouch and Forward to Cursor hygiene workflows, and fork builds are local (`t3-fork-install`), so neither runs here.

Check: `test-landing.test.ts`, `fork-reconcile.test.ts`, `ServerBrowserPage.test.ts`, `ManagedBrowserProxy.test.ts`, `ManagedIntegratedBrowser.test.ts`, `BrowserTaskBrowser.test.ts`.

## Update safety

- Apply fork/README.md for cadence, assessment, reconciliation, reporting and staging. Restrict fetch to integration branch, upstream main and v* tags. Preserve local bookmarks, heads, tags, checkpoints, operation history, refs/t3 and refs/jj/keep; dry-run and compare before deleting unused remote branches. Retire restriction only with equivalent bounds. Keep isolated offline replay (fork/replay.md) until updater supplies equivalent.
- Require same-tag release checksums and Linux archive at dispatch, claim and build; download before VPS build. Distinguish unreadable from absent. Record missing assets, resume when published; incomplete release cannot block newer complete release. Newer attempt never superseded by older. One attempt per tag; duplicate/restart resumes, no reclaiming superseded attempt. Re-send unclaimed after interval unless newer landing starts cooldown. Block and notify once at three consecutive unclaimed across tags; reset on claim.
- Protect progressing claims and pending owner choices. Quiet after redispatch interval: notify once; newer published tag may supersede quiet unlanded work except owner holds. Same-thread reclaim refreshes only; no fetch or unblock. Only active holder may record owner block. Preserve its thread through takeover/duplicates until answered or retry. Publication block retains retry even if landed.
- Track claim, source, process group, stage and owner before work outlives launcher. Status read-only with evidence/next action. Positive group and owner absence plus proved remote completion needed for interrupted. Live or unknown (including PID reuse, old locks, surviving children or unresolved VPS) freezes hourly clone and claim, requires confirmed takeover. Under attempts lock recover stopped valid claimed builds by ordinary dispatch once per landed source and attempt; repeat holds until retry/new source. Never recover owner holds, recovery targets, unassociated or genuinely failed builds or already satisfied updates.
- Settle receipts before recovery; finish completed staging, report partial activation, never select by recovery. No-source-receipt builds only explicit recovery; keep recovery selected until next build. Unproved VPS switch blocks Mac until confirmed, even over earlier same-source success. Repoint all owned version launchers including install-script paths, never foreign ones. Install only selected validated signed copy; journal build receipts, repair interruptions and preserve immediate rollback even if retention fails (block next stage, not current install). Quit watcher survives force quit and detects reopened/reused PID by start time.
- Test controlled local and remote interruption, restart/retry, dry-run nonmutation, real conflicted preparation, authored-only selection in non-colocated jj, Node refusal, v2 history and v3 omissions, and rerun reviewer reconciliation fixtures.

Check: `fork-replay.test.ts`, `jj-fetch-hygiene.test.py`, `fork-nightly.test.ts`, `fork-vps-runtime.test.ts`, `fork-upstream-receipt.test.ts`, `fork-reconcile.test.ts`, `check-changed.test.ts`.

## Guidance

- Keep AGENTS.md fork section last. Carry upstream constraints and guide mappings, not GitHub workflow or mobile build defaults. Preserve manual-only contribution-triage, launch-video and test-t3-mobile metadata and agent YAML.

## Pi transcripts

- `PI_MODEL_SELECTION` is `openai-codex/gpt-6-luna`, and every `pi_transcript.ndjson` is recorded live by `apps/server/scripts/record-pi-rpc-replay-fixture.ts`. The recorder gives Pi an agent directory holding only the user's `auth.json`, so global Pi settings never reach a recording. Luna streams zero usage until a message ends and no thinking for these prompts, so the Pi output assertions in `simple/` and `thread_rollback/` accept a recording without a thinking block or a streamed token breakdown. `keepRecentTokens` is 30 so Luna's short replies still compact.

Check: `PiReplayFixtures.integration.test.ts`.

## Touchpoints

- `scripts/fork-touchpoint-ratchet.test.ts` measures changed lines (added + deleted) against `fork/upstream-receipt.json`'s `upstream.target.sha` in one `git diff --diff-filter=M --numstat`, for every source file listed in `fork/upstream-touchpoints.json` and every upstream test file (`*.test.ts`/`*.test.tsx` outside `*.fork.test.*`, `.repos/` and `apps/mobile/`). A source file fails above its ceiling or below it by more than the slack, so ceilings tighten downward. An upstream test file fails when the fork modifies one missing from `fork/upstream-test-touchpoints.json` (fork cases go in a sibling `*.fork.test.ts`), when it grows past its ceiling, or when it shrinks without the ceiling following. Works in both Git and non-colocated SlipJay JJ workspaces.

Check: `fork-touchpoint-ratchet.test.ts`, `test-landing.test.ts`.

## Dependency updates

- Check docs/dependencies.md, lockfile downgrade audit, patches against installed SDKs and native builds, including standalone scripts. Keep .repos snapshots read-only and out of product imports.

## Replay compatibility

- `Migrations.ts` keeps upstream positions; `PeachMigrations.ts` inserts fixed Peach slots. Only the composed manifest supplies ledger IDs. For a new local migration append the next ledger ID, import and tuple in PeachMigrations, and one line to `fork/migrations.lock` (Git blob ID via `git hash-object <file>`, basename, ledger name, any earlier names, space separated). Never regenerate historical lines to pass a check. Preserve legacyThreadPullRequestKey for 050/074, the released alias in `earlierMigrationNames` at 089, and ThreadMessageSearch at 090.
- Run trusted `prepare-merge` even with no manifest conflict. It checks each history against its own baseline, stages renumbered files and updates the lock for new upstream appends. A paired test's literal before/after cutoffs straddle the **new** ledger slot (not necessarily the previous upstream slot); inspect other references manually. Stop on refusals. For runtime conflicts compare the whole upstream diff, including clean hunks; review startup, service preflight and build head separately, keeping prepared registration. Check Migrations, reconcileV2PreviewMigration, servicePreflight, serviceLauncher backup/restore and fork-reconcile tests.
