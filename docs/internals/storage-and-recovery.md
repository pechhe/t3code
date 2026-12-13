# Storage and recovery

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Persistence read paths

- Pool up to four readers on overlap for nonmutating projections, client snapshots and live shell streams. One filtered snapshot per active/archived batch. Inherit caller interruptibility including waiting and finalizers. Decisions on writer, decode outside transactions.
- Page indexed compactable events retaining replay anchors and pending imports. Unpinned settled with no live runs, turns, items, requests, children or provider background tasks: remove message/node/item/provider-turn updates except command IDs, subagent anchors and newest event. Always preserve command replies. Recheck in deleting SQL. Batch by rows and 4 MB. Before deletion mark highest removed per thread (120). Snapshot resumes below its boundary only; shell and other threads replay. Refuse rebuild after any mark.
- Reclaim up to 4,096 pages/min within 24h. Legacy auto_vacuum=0 needs one explicit doctor repair (stop, compact, VACUUM to incremental, restart), not scheduled; show storage notice on free pages. Validate upgrade and identical reads, command retries, sparse paging, settle/resume races and resumable reclamation via event-compaction-equivalence on a copy. Compare projection digests, table sizes, duration and longest stall.
- Check query plans: shortlist usage-limit failures then latest executed root error; transactional per-run counts (126 replaces 091, insert/delete/move not text, join current status); minimum message ordinal expression index; SQLite scalar payload comparison; provider ownership via owner index then node lookup for control, recovery, rollback and full reads. Typed full reads use covering thread/type/status (129), payload by rowid and ordinal/ID sort; conversation index only window/tail. Compare identical payload/order on 262144 rows/32 threads, half in largest. Use partial watch index for applicable live sweep; preserve predicates as indexes evolve. Plan changes are not latency measurements.
- BackgroundGitWork for PR discovery and settlement; only unarchived branch records, skip no-branch/no-PR before shortest inactivity threshold. Trace writer lease holder at acquisition, admission episode/reason, BEGIN/body/COMMIT separately. Preserve lock wait. Drop successful sub-ms spans unless warned or waited ≥5ms. Rotate gzip with 360 backups including legacy, readable by diagnostics and CLI. Parent ws.rpc spans to client; distinguish idle freeze and stall, record load, free memory and swap.

Check: `Sqlite.test.ts`, `ProjectionMaintenance.test.ts`, `FoundationPersistence.test.ts`, `ws.test.ts`, `ProjectionStore.test.ts`, `nodeSqliteClient.test.ts`, `DatabaseStorage.test.ts`, `observability.test.ts`, `logging.test.ts`, `TraceDiagnostics.test.ts`, `RpcInstrumentation.test.ts`, `EventLoopMonitor.test.ts`, `ThreadPullRequestService.test.ts`, `ProjectionSettlement.test.ts`.

## Detail expiry

- Six-hour maintenance before event pruning, 10% duty, storageCleanup.threadDetailAfterDays default 14 in file, null disables. Recheck same settledAt every write: cutoff, no active override, pin, active work, wait/watch in either direction, bound schedule or active/idle/paused/undelivered parent. Bounded writes irreversible. Resume stops further removals; settlement restarts clock. Track completed epoch (137).
- Keep all messages and command/tool/reasoning/diff/search timeline lines in wire shape without details. Mark at, afterDays and removed command UTF-8 bytes (still count historical tokens). Rebuild handoffs from structured history with Command and Exit code via stored input else first line only. Render summary in original context or coverage, sync item, drop delivery text. Preserve bookkeeping and recovered context.
- Subagent link/status and one-line answer; records also title (80-char fallback), model, times, tokens. Strip prompts including workflow member, progress and full result. Preserve pending/claimed deliveries, parent pauses and remote children. Read status answer and match follow-up retries from child messages. Show type-specific removal and delay on timeline, panel, mobile and inspector. No fetch, Open diff or unmatched native launch Refresh. Shipped clients see withheld. Inherited runs stay expired.
- Keep leaves needed by superseded attempts. Unlike ordinary pruning, retain only newest event plus prompt anchor, creation and first running event per attempt. Mark per-thread boundary, reject rebuild and command retry (OrchestratorCommandReplayExpiredError), never partial replay.
- Startup/shutdown: recover older terminal owners even outside active/latest snapshot, cancel pending/running provider turns via normal events. Check each terminal state, completed turns and repeated recovery. Keep shared retention guard. Retire repair on equivalent coverage.

Check: `FoundationPersistence.test.ts`, `Orchestrator.receipt-race.test.ts`, `ContextHandoffBudget.test.ts`, `OrchestratorMcpService.test.ts`, `shippedClientCompatibility.test.ts`, `itemDetail.test.ts`, `ProjectionRecovery.test.ts`.

## Secret reads

- `ServerSecretStore.get` answers repeated reads, missing secrets included, from memory; a write, create or removal through the store forgets the cache, and any change in the secrets directory (such as `t3 connect` writing from another process) clears it; when the directory can't be watched, every read goes to disk.

Check: `ServerSecretStore.test.ts`.

## Persistence write paths

- Claude/Codex/Pi: ≤one stream write per item per 400ms including reasoning/plans, immediate final flush. ACP text snapshots 50ms. Time-ordered UUIDv7 suffixes. Preserve replay log, application sequence index for MAX and catch-up and sparse command index; drop correlation index. Update changed columns only. No durability concessions, one-off shrink, group commit or smaller pages at read expense.
- Passive checkpoint 4,000 frames, writer backstop 10,000. Worker gates autocommit mutations and BEGIN on its own WAL state. Below 250,000 frames release admission within 1s; wait again only on checkpoint progress or WAL restart. At ceiling require reset possible even if fully backfilled but pinned. Transaction may cross; block next mutation. Cancellation before post executes nothing, after post finish under lease. Report held episodes on release, cancellation and clearing: identity, reasons, start/end/peak frames, duration and counts; no spurious idle log.
- Test with and without worker authorizer including real Node 22: CTE and persistent PRAGMA writes held, CTE reads allowed, cancellation/release, truncation after pin and 48 MiB burst. Compare replay written bytes separately from sidebar/open/full snapshot read cost.

Check: `IdAllocator.test.ts`, `nodeSqliteClient.test.ts`, `Sqlite.test.ts`.

## Process ownership

- OpenCode, detached ACP runtimes (Grok and Antigravity), Pi, Codex app-server sessions and terminal PTY session leaders are recorded under the state directory and forgotten when they exit; at server start, and after the desktop has stopped its servers on quit (waiting up to 3 s for a server it stopped whose stop timed out to exit, and not at all for a live server it did not start), a recorded group whose owning server is gone gets SIGTERM, then SIGKILL after 2 s; a recycled pid (start time, group or command line differ) is never signalled. Codex keeps piped stdio and owns a detached POSIX group through the Effect spawner's POSIX default.
- Each adopter except OpenCode records its group through `trackUntilExit`, in the background, so spawning never waits on the process-table read; OpenCode keeps upstream's `OpenCodeServerLedger`, which records while the server starts and forgets when its scope closes. Where a runtime also opens a systemd scope, that scope is stopped when the process it launched exits, so a daemon a tool detached with `setsid` stops too, and a runtime that starts again within one session (Pi, for its compaction point) stops the old process's scope and starts the replacement in a fresh one.
- Cursor now uses an in-process SDK, not an ACP CLI: its internal command spawns expose no owned child group here and are deliberately not recorded. Non-detached ACP children and Windows are not recorded, because their pid is not an owned POSIX group. Codex discovery probes are short-lived scoped processes and are not recorded. Pi's installed RPC SIGTERM handler kills its tracked detached commands; Codex's installed JS launcher forwards SIGTERM to its native child. Cleanup of commands that leave an ACP/Codex group depends on the CLI's own shutdown handling, which is not guaranteed here. A terminal's shell group is recorded because the manager cannot reattach its PTY after a crash, despite its Linux scope surviving restarts; shell job-control groups and deliberately detached jobs are not covered.

Check: `OpenCodeServerLedger.test.ts`, `agentScope.test.ts`, `AcpJsonRpcConnection.test.ts`, `packages/provider-pi/src/server/rpc.test.ts`, `packages/provider-acp/src/server/adapter.test.ts`, `packages/provider-cursor/src/server/adapter.test.ts`, `packages/provider-muse/src/server/adapter.test.ts`, `packages/provider-opencode/src/server/adapter.test.ts`, `packages/provider-pi/src/server/adapter.test.ts`, `ClaudeAgentSdkQueryRunner.test.ts`, `CodexProcessGroup.test.ts`, `apps/server/src/terminal/Manager.test.ts`.

## Development state

- Deterministic dev port runner for multi-instance local workflows; `migrate-dev-db` keeps stopped lead families (a stored `limitRecovery` choice never makes a family live, #113: upstream still counts it, and the 25 Oct merge restored upstream's line until SJ-5.19 removed it again) and tolerates foreign-key pruning; dev and `migrate-dev-db` default to the `.t3` of a linked git worktree or secondary jj workspace (SlipJay's, with or without a `.git` file), from its root or any nested directory, over an ambient `T3CODE_HOME`; an explicit `--home-dir` / `--base-dir` wins; `t3 pair` in such a workspace never falls back to the shared home; a SlipJay workspace directory or unreadable `.jj` where no root is recognised refuses to start rather than use the shared home.
- The spawn environment raises Node's HTTP header limit (1 MiB unless the developer set `--max-http-header-size` themselves) so a browser's shared `localhost` cookie jar does not make every preview request fail with 431.
- The server dev watcher watches server sources, its manifest and each workspace package source directory, excluding dependency directories and their ancestors so installs do not restart it. New worktrees seed from the reusable `~/.t3/dev-seed` database when it exists, because the owner's live databases are far over the 500 MiB automatic limit and an empty worktree cannot show a UI.
- A worktree's dev server skips the startup project and thread unless `--auto-bootstrap-project-from-cwd` asks for them: started from `apps/server`, the thread took the project's default and claimed a SlipJay workspace on every fresh database. `pnpm-lock.yaml` keeps the `@pnpm/exe` entries that an older standalone pnpm writes when it switches to the pinned version, so running pnpm on such a host, as on `peach-box`, leaves no change for a landing to carry.

Check: `dev-watch.test.ts`, `migrate-dev-db.test.ts`, `devHome.test.ts`, `dev-runner.test.ts`.

## Rejections

- An unhandled promise rejection is logged and the server keeps running. Upstream's Cursor guard exits the whole process with code 1, which stops every agent on the environment; a stale-ref preview snapshot did this repeatedly on peach-box (fixed at its source in `ServerBrowserPage.snapshot`).

Check: `CursorSdk.test.ts`.

## Terminal output

- Verify OutputText.test.ts and tool session listings. Empty when none open; most recently changed by default, 200 lines, limit 2,000.
