# Context selection

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Threshold precedence

- Drag sets thread.compact-at.set; double click/tap clears (null) or opens provider settings when already following default. No width-changing label. Pending until provider report; faded draggable ceiling when unknown on Codex/Antigravity. Apply compactAtBounds everywhere. Precedence: thread > modelCompactAt by slug across instances (Providers → Models, thousands, All environments writes each) > instance Auto-compact after.
- Claude: 67k floor, window = point + 33k (100k–1M), report effective point including default window − 33k. Resume on change next turn unless background work. Codex/Antigravity: 100k floor, session start/resume only; total model_auto_compact_token_limit vs AGY_CLI_AUTO_COMPACT_OVERRIDE (report clamped to model window).
- Pi: read-only marker reflects effective reserve. Before first turn write enabled and model reserve max(16k, window − point), restart on change; defer live edits to next start. Lock .t3-compaction.lock (15s stale), journal replaced reserves in .t3-compaction-overrides.json, restore only on clear. Decode legacy rollover events/rows, setup, experiment evidence and unused memory table.
- Migration 080 must copy dragged thresholds to compact_at, projections and events without model bounds. Preserve unused rollover columns and table 156.

Check: `orchestrationV2.test.ts`, `Orchestrator.compact-at.test.ts`, `RuntimePolicy.test.ts`, `apps/server/src/serverSettings.test.ts`, `packages/shared/src/serverSettings.test.ts`, `ClaudeAdapterV2.test.ts`, `CodexAdapterV2.test.ts`, `compaction.test.ts`, `080_ThreadCompactAt.test.ts`, `compactLine.logic.test.ts`.

## Summariser isolation

- Providers picker: per Claude instance optional compactModel, own account by default, disable non-text accounts. For send, meter, idle and typed /compact choose at turn start; chip uses same policy, omit unknown names on old servers. Default cold-only: only past expiry of latest non-compactedWith usage; unknown stays local. Cold or unrestricted without override uses ranked policy text models if available, else in place.
- In-session choice is adapter-only. Never mutate conversation selection, window or threshold, including reopen. Skip undersized native window with windowTooSmall. No retry after native start. Name actual model on item, chip, device flag, send tooltip and all timeline renderers.
- Cross-account: refuse background tasks/running agents. getTurnStartHistory, not just current projection; include messages, plans, capped commands and dynamic tool I/O with IDs, previous summaries/handoffs. Fit chosen window (default when unknown), first user plus newest first. Fail empty without resetting. Retry generation through eligible ranked policy text models in resolver order if managed; on exhaustion keep session.
- Re-read after call; never overwrite a replaced session. Clamp to 8,000 UTF-8 bytes; full_thread_summary without replay, coverage marker explicitly replaces earlier context and never travels alone. Clear native thread/head refs and context usage. Self-settle with token counts and model; no provider turn until fresh start.

Check: `claudeCompaction.test.ts`, `ProviderTurnStartService.test.ts`, `CompactionTranscript.test.ts`, `ContextHandoffService.test.ts`, `ClaudeAdapterV2.fork.test.ts`, `compaction.logic.test.ts`, `ProviderSettingsForm.test.ts`, `packages/client-runtime/src/work-log/presentation.test.ts`.

## Utility selection

Verify the pooled picker visually.

- Keep Threads key textGenerationModelSelection, search and project scope. Source control, voice cleanup and review guides inherit unless set. Composer picker keeps pooled account if possible else first in user order. Retry missing Pi text models once with extensions, still without tools or MCP.
- If enabledModels exists, hide nonmembers including new models. Keep Pi order, append newly enabled, retain foreign-machine preferences. Starring reveals. Write visibility/order/favourite edits under Pi lock preserving thinking suffixes and unmatched patterns.

Check: `enabledModels.test.ts`, `packages/provider-acp-registry/src/server/driver.test.ts`, `packages/provider-muse/src/server/driver.test.ts`, `packages/provider-opencode/src/server/driver.test.ts`, `packages/provider-pi/src/server/driver.test.ts`, `packages/shared/src/serverSettings.test.ts`, `packages/provider-pi/src/server/textGeneration.test.ts`.

## Memory indicators

- Pi `notify` messages of type `info` that start with `Observational memory:` never become timeline notices (warnings, errors and other extensions' info notices still do); `updateExtensionStatus` coalesces rotating braille spinner frames in `blackhole` status updates so background passes do not spam session updates; the device context bar shows a bare black-hole glyph (a lit ring with a tilted disc passing behind and in front) with no percentage on every compactable thread; on compactable threads without Blackhole memory, the glyph stays unlabelled and opens a Compaction popover showing the "Until compaction" meter, compaction count / "Compacting…", freed tokens (carried on `compactionSummary` independently of transcript pagination), VCC recall stats when present, and "Compact now". While any compaction of the thread runs on any compactable thread, the bar reads `compacting…` in place of its compact action and bright clumps orbit the glyph's disc (stopped at rest and under reduced motion).
- When a compaction completes and the thread's context use falls, the bar plays once on any compactable thread: the lit segments being folded away fall into the glyph, which swells and swallows them while the token count falls; a compaction that completed while the user was on another thread or the window was hidden or unfocused plays when they next look, for as long as the app has stayed open; nothing plays on opening a thread that has not compacted since it was last seen, without a completed compaction, or under reduced motion.

Check: `blackholeStatus.logic.test.ts`, `compactionPull.logic.test.ts`, `MessagesTimeline.logic.test.ts`, `orchestrationV2Projection.test.ts`, `ProjectionStore.test.ts`, `packages/provider-pi/src/server/adapter.test.ts`.

## Usage estimates

- On open only, dim last read on refresh. orchestration:read loads local stats first; diagnostics:read and records required for additional quotas, coalesce and strip cached/in-flight on permission loss. No broadcast or polling. Read parent then delegated descendants once across follow-ups and dedupe records. Only absolute transcript native IDs on transcript drivers.
- One Pi scan: totalTokens including Antigravity, cache history, compactor and recall calls/errors. Downsample preserving peaks and recall steps. Use Usage rates, overrides, aliases and resolver; estimate zero Pi costs. Split cached/fresh/helpers or use token shares without counting reasoning twice. Localised bar and sparkline in both modes, compact before two turns. Per-cycle counts through six compactions, average turns, hover drops and fresh-token dips, amber only latest floor ≥60% threshold.
- Only matching live weekly windows. Serialize/coalesce nonprovisional scans with shared timeout, cancellable walks, hourly untilTime and usage for windows under a day old. Nested impact = used percentage × thread share of matching spend or tokens since reset minus duration (else seven days ago). Isolate sourcePath including nested/disabled roots. Separate Antigravity Gemini and Claude/GPT by family, pair native/Pi only with matching credential fingerprint. Strip claude-subscription- unless ambiguous. Omit metered, model-scoped, unqualified multi-login, overlapping, refreshing, incomplete or unknown totals; never infer 100%.

Check: `RpcAuthorization.test.ts`, `threadUsage.logic.test.ts`, `ThreadUsageService.test.ts`, `UsageService.test.ts`, `threadUsagePopover.logic.test.ts`.

## Idle reporting

- A compaction Pi runs with no active turn appears as a compaction item on the run that ended last, persisted with no run subscriber, and its post-compaction estimate becomes the provider thread's `contextUsage` with its own `updatedAt`. The meter shows provider-thread usage over the latest turn's usage only when that `updatedAt` is newer; usage without one keeps the turn-first rule, so other providers are unchanged. A compaction that started idle and ends after a new turn began finishes on the earlier run, not the new one, and installing that turn keeps the newer reported usage over the turn input's.

Check: `packages/provider-pi/src/server/adapter.test.ts`, `ProviderSessionManager.test.ts`, `apps/web/src/lib/contextWindow.test.ts`.

## Preemption warnings

- Suppress only those three `warning` notifications while compaction is active (`turn.activeCompaction` or `state.idleCompaction`); other warnings during compaction and the same warnings outside compaction continue to surface.
- Only Antigravity warning: turn-end, Bridge tool call failed with unresolved Pi tool call, and Compaction interrupted a parked agy turn with tool results to resend qualify.

Check: `packages/provider-pi/src/server/adapter.fork.test.ts`.

## Banner slots

- No Pi extension status ever appears as a composer banner in the web client; no other banner loses its slot. `extensionStatuses` still reach the client on the provider session, and the mobile app's own status label is untouched.

Check: `ChatView.logic.test.ts`.

## Cache expiry

- The Pi adapter reads each model's declared `promptCache.short`/`promptCache.long` lifetimes from Pi (`get_available_models`/`get_state`) and Pi's `cacheWarming` mode from `settings.json`.
- It dates each assistant request's cache entry from the message `timestamp` plus the model's matching tier lifetime (falling back to 1 hour / 5 minutes only when `cacheWrite1h` is present without `promptCache`), keeps the longer declared tier on fully-cached reads so a 1h cache is not treated as expired early, and extends short caches (`< 30m`) by Pi's 30-minute idle warming cap when `cacheWarming === "idle"`. Models without declared `promptCache` or `cacheWrite1h` (such as Antigravity and Codex) report no `promptCacheExpiresAt`. `IdleCompactionService` and `idleCompactionWindow` remain the sole idle-compaction mechanism: for Pi, `piIdleCompactionWindow` enforces an 80K token floor and schedules `/compact` 30 seconds _after_ `promptCacheExpiresAt`, or 15 minutes after `completedAt` for Antigravity models and 30 minutes after `completedAt` for other models when no cache lifetime is reported. **When you return** stays Claude-only.

Check: `compaction.test.ts`, `packages/provider-pi/src/server/adapter.fork.test.ts`, `IdleCompaction.fork.test.ts`.
