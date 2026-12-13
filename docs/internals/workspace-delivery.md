# Workspace delivery

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Checkout lifecycle

- One rule owner: nearest .git or .jj boundary, including colocated and pre-config repositories. Driver reports integration bookmark, only Git syncs a branch to threads. Cover status, diff, files, checkpoints and restore. Allocate before launch unless explicit main. Resume/create item-bound checkout for Forge, never delete a resumed workspace on cancel. Attach project for chores on allocation (nonfatal after cleared start) and replace/clear on adoption (refuse on failure).
- Migration 084: durable intent before start --attempt. Bind only after settlement. On timeout/error/lost receipt reconcile once: use finished checkout, release unfinished, retain running/unknown. Keep cause and last 1,000 chars SlipJay error only. Name attempt, uncertainty and retry same launch request or inspect with attempt show; fresh request allocates again. Startup sweep respects worktreePath and attachments. Release unbound except finished retryable preparation of latest launch; release restart-cancelled preparation. Record refusal with reason.
- For removed landed/clean workspace, recover once across simultaneous next message and terminal. Keep strip and Forge link, take linked/attached item only if free, never join another checkout. Tell agent on first turn: created vs resumed per receipt, else unconfirmed, explain missing item. Confirm exact landed missing path without retirement for legacy integration branch; fail allocation for retry. Ordinary branchless failure may rebind to project with allocate-before-editing warning. Recreate ordinary branch-bound worktree from branch or fail visibly; never substitute delegated workspace.
- On move/detach or stream loss without provider terminal interrupt open calls, unlike normal background commands. After running transition, guarded failure must settle exact attempt even on preparation/start error without overriding interrupt or successor. Replay must not strand or resend possible accepted prompt; keep guard until upstream passes these cases. Isolated Codex sandbox writes shared store and unique per-turn shell TMPDIR, not shared app-server env. Remove on turn/thread/server end.

Check: `ProviderTurnStartService.test.ts`, `JjVcsDriver.test.ts`, `SlipJayProject.test.ts`, `GitWorkflowService.test.ts`, `WorktreeBranchSync.test.ts`, `WorkspaceProvider.test.ts`, `WorkspaceAllocationSweep.test.ts`, `ThreadLaunchService.test.ts`, `WorkspaceRebind.integration.test.ts`, `RunExecutionService.test.ts`, `RuntimePolicy.test.ts`, `CodexAdapterV2.test.ts`, `ManagedAgentService.test.ts`, `apps/server/src/config.test.ts`, `apps/server/src/mcp/toolkits/project/handlers.test.ts`, `WorktreeMcpService.test.ts`.

## Archive safety

- Detect HomeDirectory/{.slipjay,.slipway,.pi}/workspaces/<name> consistently at cleanup and turn start (.jj adds reason). Retire only settled/deleted, never by Git inactivity. Protect running, shared, open sessions and unsettled work. No git clean or fallback. Retire operation ID derives from thread, directory and settlement epoch ms or unsettled, sanitised ≤128 characters. Retry same operation, never release later settlement. Report retained checkout on refusal/uncertainty/silence; missing or failing CLI unavailable.
- Restore latest at exact missing path; no archive fails visibly. Existing checkout retire-result uncertain/retiring fails release_unresolved; allow retired, refused, absent record or absent CLI. Bound calls to 10 minutes and 4 MB.

Check: `slipJayRelease.test.ts`, `storageCleanup.test.ts`.

## Runner surfaces

- One header tag: own Forge Spec, stage/time then outcome with Log, Fix and Dismiss; otherwise runner work by Spec. Pin above runner lanes. Use recorded Spec then submitting thread. Open recorded result. Land from panel, cancel or fix. Preserve through checkout removal. Inline timeline chips for submission and finish (run-less landing notifications on watch and nonwake end; wake records itself). Live progress in header.
- Arm on active snapshot only. Recover retained outcome once per operation after restart. Wake owning thread once for failure, cancellation, decline or unknown, not publication, historic replay, already-returned CLI verdict, settlement or ambiguous ownership.
- Use runner state only. Tickets show Spec/title or chore commit, queue vs execution time, screening occupancy and publish lane. Today’s landed and failed-screen counts. Releases by repository across local projects, fallback deploy list for old runners. Show actual blockers including images, audit and next run, verification, deploy, approval, paused, Next release HH:mm London vs red Release held with reason and Release failed. Show live Production and health separately from newer failure/rollback. Only latest rolled-back attempt warrants rollback label.
- Distinct release header button: age per repo, tinted active phase and elapsed, red failed or idle withheld (not scheduled). Popover ordered phases, runner stage, typical duration and only observed times. Candidate pre-check one line. Start/retry/dismiss, disabled Nothing to release, failure opens new thread with runner reason. Notify once per app across connected environments for release, failed deploy, rollback or refusal regardless of initiator, respecting thread settings.

Check: `SlipJayLandings.test.ts`, `slipJayLandingState.test.ts`, `slipJayCheckout.test.ts`, `ThreadWatch.test.ts`, `119_SlipJayLandCommandIndex.test.ts`, `MessagesTimeline.logic.test.ts`, `OrchestratorMcpService.test.ts`, `SlipJayBox.logic.test.ts`.

## Release approvals

- Release a SlipJay repository from the runner popover with one press through `slipjay promote` then `--confirm`, the one route agents and the owner share and the same runner release automatic promotion files, with no T3 release logic of its own; a candidate that failed verification is never confirmed, a release runs only in a checkout of the repository it is filed under, and the server owns each release's progress and failure (`SlipJayReleases.promotions`) so they outlive the request and reach every client, with a failure flagged beside the tag until it is retried, dismissed or production no longer needs it; one approval card per repository, answered once, case-insensitive repository keys (open); scheduled-task prompts do not read as the user's.

Check: `ReleaseApprovals.test.ts`, `ReleaseApprovalShell.test.ts`, `SlipJayReleases.test.ts`, `SlipJayBox.logic.test.ts`.

## Runner settings

- Machine runner and spare settings, project policy editing, where each policy change lands as it is made (a count or level when chosen, the landing checks on leaving the box) with no Save button, and an unreadable or failed change stays on screen with Discard; Projects entry in settings sidebar opens the current project on every environment.

Check: `SlipJaySettings.test.ts`.

## Guarded commands

- One server service answers, for a working directory and command, allow or deny with the guard's `permissionDecisionReason`, by feeding `slipjay` on `PATH` the hook JSON the harness hooks fed it (`Bash`, `tool_input.command`, `cwd`); every driver asks it before the command runs — Claude's in-process `PreToolUse` hook (in every permission mode, since `canUseTool` is not called under `bypassPermissions`), Codex's command approvals, an ACP provider's permission request, Pi's injected `tool_call` hook, and T3's own MCP `Bash` path — and a denial blocks the call with the guard's message while an allowed call leaves today's approval logic untouched; only command tools are judged; a guard that is missing or fails lets the call through, as the hooks did; asking in full access must not surface Codex's own MCP approval, so the thread's `t3-code` server carries `default_tools_approval_mode: "approve"` as Claude's `mcp__t3-code__*` wildcard pre-approves it, and a Codex thread asks about commands, never about T3's tools; a full-access Codex turn answers every approval request that reaches it (commands, patches, permissions, MCP), whether or not its working directory is guarded at request time, so a guard re-check that fails never becomes a prompt; cost stays off the hot path: the governed-workspace test is memoised per directory (nearest `slipjay.json`, then jj's primary checkout, the hooks' order) and answers are cached by directory and command for a short TTL, so an ungoverned repository spawns no process and a repeated command asks once; a driver whose calls T3 cannot block (Cursor, and any provider with no guard port) is reported unguarded rather than silently passed over, in the provider snapshot's `toolCallGuard` and named in Settings → Providers; the per-harness hooks this replaces stay retired (`~/.claude/settings.json`, each T3 Claude account's copy, `~/.codex/hooks.json`, `~/.agents/bin/pi-guard.mjs`).
- For each provider approval change check guardability and route through this service, not another hook.

Check: `SlipJayGuard.test.ts`, `ClaudeAdapterV2.test.ts`, `CodexAdapterV2.test.ts`, `AcpAdapterV2.test.ts`, `mcpExtensionSource.test.ts`, `clientPolicy.test.ts`, `providerStatus.test.ts`.

## Refresh cost

- Buffered landing changes are taken as one batch; one refresh per watched checkout per pass; landing changes refresh only the checkouts concerned.
- Cost grows as landings × visible workspace rows.

Check: `VcsStatusBroadcaster.test.ts`.

## Draft preparation

- A draft with a project launches its server thread at once with no first message (`launchThread` without `initialMessage`): the server prepares its workspace in the background and then opens its provider session under `IdAllocator.derive.firstProviderSession`, the id the Orchestrator gives a never-run thread's first run, so Send reuses the running process.
- In a workspace that is the thread's own, the warm-up first admits the first run's custody (`ThreadLaunchService.warmFirstRun`, run id `IdAllocator.derive.run` ordinal 1, as a launch carrying its first message already does), which the never-run release ends before giving the checkout back. Once that session is open, the warm-up also learns its process's SlipJay controller identity (`WorkspaceCustody.primeControllers`, reused while `/proc/<pid>/stat`'s start time holds) and, in a workspace that is the thread's own, captures the first run's baseline (`CheckpointService.captureFirstRunBaseline`: root runs share one scope per thread, and the first is ordinal 0), so Send asks SlipJay nothing and only checks the baseline exists.
- A Send that arrives while that workspace is still being prepared waits for it: at turn start the run goes back to workspace preparation and is released once the launch's preparation ends, instead of starting in the project checkout and being stopped when the workspace binds (which ended the first turn silently and needed a second message).
- The launched thread stays hidden as a draft (hero, no sidebar row of its own) until it has a run or message. Switching the draft's project or discarding it deletes the thread with `onlyIfUnused`; deleting a never-run thread releases its own SlipJay workspace and closes the session opened ahead (outbox effect `thread-workspace.release`).
- A client-created top-level thread (not a fork or side chat) with no message, idle 30 minutes, is deleted the same way (`UnusedThreadExpiryReactor`); an unsent draft whose launched thread is gone takes a fresh thread id and launches again.
- The one-warm-thread-per-project limit is per client (one draft per project), with the expiry as the backstop. Workspace custody reuses SlipJay's capability, activation and this server's own controller identity for the server's lifetime, dropping them when SlipJay refuses with `CLAIM_CAPABILITY_REQUIRED`. Account routing reads providers with `ProviderUsageWithoutScan` set, never waiting on a usage-history scan.

Check: `ProviderSessionWarmup.test.ts`, `ThreadLaunchService.test.ts`, `UnusedThreadExpiryReactor.test.ts`, `apps/server/src/workspace/WorkspaceCustody.test.ts`, `AccountFailover.test.ts`, `draftWarmThread.logic.test.ts`, `CheckpointService.test.ts`, `apps/server/src/persistence/WorkspaceCustody.test.ts`.

## Scratch projects

- Exercise nonGitCwd and thread moves including attached checkouts. Use repository identity before assigning source-control instructions.
