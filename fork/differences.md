# Fork differences

Keep these outcomes and the linked acceptance checks. **UI** protects Peach web or desktop behaviour: changes require Henry’s yes, even on adoption. A retirement condition is necessary, not permission. See [ownership and update policy](README.md).

## Baseline

- Upstream: v0.1.16-nightly.20261210.6017 (`ec48caeb715617e5f79e158d4563c27921c6e798`)
- Fork before merge: `3cc0a50b9c7cd9db1ac55714fced86614db2cee1`

## Entries

### compact-line

**UI** · Drag a per-thread auto-compact threshold; reset to bounded per-model defaults across accounts. Keep harness-native compaction, not rollover nudges. [Checks](../docs/internals/context-selection.md#threshold-precedence)

Retire when: upstream ships a per-thread compaction point.

### compact-model

**UI** · Let Claude choose a separate summariser model/account, cold-only by default. Show the model actually used, preserve fallback boundaries and fail honestly. [Checks](../docs/internals/context-selection.md#summariser-isolation)

Retire when: upstream lets a compaction pick its own model.

### utility-model

**UI** · Use the pooled composer picker for Utility model and its dependants. Sync Pi model visibility, order and favourites both ways without overwriting unrelated settings. [Checks](../docs/internals/context-selection.md#utility-selection)

Retire when: upstream supports pooled/extension Pi models and `enabledModels` sync.

### agent-policy-roles

**UI** · Validate immutable policies. Enforce stance, authority, one writer role, independent reviewer and explicit multi-model choice by fit. Keep favourites, model notes, safe concurrent edits and recovery nudges. [Checks](../docs/internals/delegation-policy.md#role-admission)

Retire when: upstream ships an equivalent covering the requirements.

### provider-overload-failover

**UI** · Route explicit overloads away from the affected model/account. Preserve bounded recovery, cancellation and the distinction from generic transport failures. [Checks](../docs/internals/model-routing.md#overload-recovery)

Retire when: upstream role or provider routing moves work off an overloaded model by itself.

### managed-delegation

**UI** · Delegate through T3 only. Preserve role and depth limits, read-only isolation, workspace custody, remote launches, pinned reviews, advice, follow-ups, stops and durable child completion/wakes. Recover an unaccepted wake at turn end even if its notification already looks complete. Schedule recoverable failures under the child lock before settlement ([recovery](../apps/server/src/orchestration-v2/DelegatedTaskRecovery.ts)); keep credential reuse and issuance on the same [task and workspace policy](../apps/server/src/orchestration-v2/ProviderSessionAccess.ts). [Checks](../docs/internals/agent-lifecycle.md#delegated-work)

Retire when: upstream ships equivalent managed scope and follow-up covering the requirements.

### run-setup-records

Expose truthful per-run setup including never-started and older runs, invoked skills, routing evidence and Persistent at admission, not current state. [Checks](../docs/internals/delegation-policy.md#run-evidence)

Retire when: upstream ships an equivalent run-setup record.

### delegation-settings

**UI** · Preview job resolution, edit role lists (one reviewer list across scopes), permissions and fast tiers; queue immediate saves safely and allow discarding invalid edits. [Checks](../docs/internals/delegation-policy.md#policy-publication)

Retire when: policy ceases to exist or upstream ships equivalent settings.

### slipjay-workspaces

**UI** · Use jj and SlipJay for workspace allocation, identity, files, checkpoints and restore. Respect explicit main launches, integration bookmarks and Spec custody without inventing Git branches. [Checks](../docs/internals/workspace-delivery.md#checkout-lifecycle)

Retire when: upstream ships a VCS driver abstraction with Jujutsu/SlipJay workspace support covering the requirements, or the fork stops using SlipJay.

### slipjay-workspace-archive

**UI** · Protect busy workspaces. Archive, restore and settle through SlipJay, reconciling uncertain retirements before a turn can start. [Checks](../docs/internals/workspace-delivery.md#archive-safety)

Retire when: upstream routes workspace cleanup through a workspace provider that archives and restores a checkout, or the fork stops using SlipJay.

### slipjay-landing

**UI** · Keep one runner tag prioritising this thread’s landing, timeline events, log/fix/dismiss and once-only connected-environment release alerts. [Checks](../docs/internals/workspace-delivery.md#runner-surfaces)

Retire when: SlipJay delivery is dropped; no upstream equivalent expected.

### slipjay-release-approvals

**UI** · Keep one owner approval per repository and the same runner promotion path for agents and humans. Never confirm failed verification or misattribute scheduled prompts. [Checks](../docs/internals/workspace-delivery.md#release-approvals)

Retire when: SlipJay delivery is dropped.

### slipjay-settings

**UI** · Keep per-machine runner/spare settings and per-project policy controls with immediate landing, visible failures and Discard. [Checks](../docs/internals/workspace-delivery.md#runner-settings)

Retire when: SlipJay delivery is dropped.

### slipjay-delivery-config

Publish t3peach only via SlipJay. Preserve pinned checks, test budgets, warmup and scratch exclusions. [Checks](../docs/internals/verification.md#gate-selection)

Retire when: not applicable while the fork uses SlipJay.

### validation-tooling

Keep full Knip passes, explicit entries, safe workspace cleanup, deterministic updater fixtures and dependency-free plain Node bootstrap checks. [Checks](../docs/internals/verification.md#validation)

Retire when: upstream declares the same runtime entries and its cleanup covers the workspace dependency trees without relying on shell expansion.

### slipjay-command-guard

**UI** · Check commands before execution across drivers with the shared SlipJay guard and show the actual denial. No duplicate harness hooks. [Checks](../docs/internals/workspace-delivery.md#guarded-commands)

Retire when: upstream ships a per-tool-call permission seam on every driver that a policy can veto, or the fork stops using SlipJay.

### landing-test-parallelism

Split expensive suites without changing cases, names or assertions; select every reader, including replay shards, within landing budgets. [Checks](../docs/internals/verification.md#replay-sharding)

Retire when: vitest runs the tests inside a file in parallel, or upstream splits these files with an equivalent guard.

### timeline-layout-test-fixture

Keep the height-contrast regression specification sensitive to runaway layout. The browser fixture is no longer shipped; do not restore that lane. [Checks](../docs/internals/verification.md#height-contrast)

Retire when: upstream adopts an equivalent smaller fixture or replaces this regression test with an equally sensitive, cheaper scenario.

### web-browser-test-removal

Keep web Vitest logic-only, no browser download or render lane. Drop listed upstream tests and helpers after merges; retain server and desktop browser tooling. [Checks](../docs/internals/verification.md#web-verification)

Retire when: only if Henry requests a comparable rendering lane again.

### build-items-hq

**UI** · Link Forge Specs, Tickets and Arcs across environments. Preserve badges, item navigation, agent reads, turn context, delivery and legacy compatibility. Exclude retired Arc reviews from Home and note delivery. [Checks](../docs/internals/forge-and-schedules.md#forge-identity-and-delivery)

Retire when: Weave integration is dropped. Retire the retained RPC and project-field aliases once every installed T3 Peach uses the current Weave names, and the `yardsmith-hq` server name once no stored native thread is registered as `legacy`.

### repository-chips-hq

**UI** · Synchronise project monograms with repository identity in Weave. Preserve explicit overrides and offline behaviour. [Checks](../docs/internals/forge-and-schedules.md#repository-marks)

Retire when: Weave integration is dropped or upstream supplies equivalent repository identity synchronisation.

### agent-role-chip

**UI** · Show role chips on subagent rows and in the thread panel. [Checks](../docs/internals/thread-navigation.md#role-chips)

Retire when: upstream shows delegated roles.

### arc-runs

**UI** · Keep thread-owned runs for standalone Specs, ordered selections and explicitly chosen groups across turns and restarts with checkpoints, bounds, pause/end, decisions and event-driven recovery. [Checks](../docs/internals/agent-lifecycle.md#arc-ownership)

Retire when: upstream ships durable multi-turn work ownership that covers these guarantees, including durable plan/current state, post-compaction context, the cross-client Forge-backed run view, continuation identity, stall recovery and authoritative wake rechecks.

### unattended-threads

**UI** · Owner-only ∞ Persistent switch on top-level composers, off by default. Keep the lit lever up when held (amber), compact pressed button, Working/Resting/Held and bounded controls in header. No polling or revived Away automation. [Checks](../docs/internals/agent-lifecycle.md#persistent-mode)

Retire when: upstream supplies equivalent per-thread ownership, bounded objective precedence, decision history, safe holds and event-driven recovery without global automation.

### thread-watches

**UI** · Wake once on relevant local or linked completion, owner input, Forge, landing, deployment or time. Child completion does not answer an owner question. Preserve one waiting state, attention precedence and sidebar shelves. [Checks](../docs/internals/agent-lifecycle.md#standing-and-waits)

Retire when: upstream ships equivalent thread and Forge item waiting.

### scheduled-tasks-extensions

**UI** · Keep Scheduled list and in-place editor, explicit role/model, machine and project targeting and safe agent scheduling. [Checks](../docs/internals/forge-and-schedules.md#scheduled-work)

Retire when: upstream ships equivalent machine/project/role scheduling.

### champions

**UI** · Keep Champion ownership, scoped learning, versioned metrics, grouped automations, observation-only reviews, Inbox evidence and missing-report recovery across environments. [Checks](../docs/internals/champion-reviews.md#champion-operations)

Retire when: upstream provides equivalent evidence-based outcome reviews, grouped automations, measurement history and case continuity across recurrences.

### linked-environments

**UI** · Link and unlink environments bidirectionally in Settings with scoped remote access and safe expiry. Thread-directory tools serve local results to both kinds of link; never relay their reads. [Checks](../docs/internals/remote-access.md#links)

Retire when: upstream ships equivalent cross-environment thread access.

### fresh-simulator-discovery

**UI** · Discover available iOS simulators before first boot, locally and over SSH. Refresh late tool availability. [Checks](../docs/internals/remote-access.md#simulators)

Retire when: upstream includes equivalent fresh-simulator discovery and late-tool capability refresh; adopt it and remove this port record.

### thread-handoff

**UI** · Keep Continue elsewhere, wrap-up, stop-and-move, waits and jj custody on upstream handoff. [Checks](../docs/internals/remote-access.md#moving-threads)

Retire when: upstream adds graceful delegated-task wrap-up, stop-and-move, carried waits, and jj/SlipJay workspace handoff; retire each extension as upstream covers it.

### account-pools

**UI** · Choose a model once; route across accounts serving that exact model using Primary, Overflow, limits and holds. Exclude usage-only providers and preserve mobile account picks, credential refresh, usage grouping and manual control. [Checks](../docs/internals/model-routing.md#routing-and-metering)

Retire when: upstream ships routing across accounts that serve one model. Retire the credential repair when upstream refreshes credentials on reused account sessions.

### pi-accounts

**UI** · Manage Pi account credentials per provider in Accounts, with locked updates and no secret disclosure. [Checks](../docs/internals/model-routing.md#pi-credentials)

Retire when: upstream manages Pi credentials per provider ID.

### pi-vcc-hybrid-settings

**UI** · Keep per-provider Hybrid VCC settings for supported Pi instances and preserve unrelated extension configuration. [Checks](../docs/internals/provider-sessions.md#hybrid-vcc)

Retire when: upstream adds native Pi extension settings UI covering `vccHybrid` or `vcc-hybrid` is dropped.

### phi-browser-backend

**UI** · Allow selecting Phi for agent browsing and keep preview routing to the intended lane. [Checks](../docs/internals/browser-sessions.md#phi)

Retire when: Phi is dropped.

### managed-browser-roles

**UI** · Scope browser access to eligible roles, backend and persona; default to integrated. Isolate login state, revoke access and clean up. [Checks](../docs/internals/browser-sessions.md#role-grants)

Retire when: managed roles are dropped or upstream ships equivalent role-scoped browser tools. Retire the provisioning adaptation when upstream supplies equivalent project-service wiring that passes the credential regression.

### preview-browser-lifetime

Close profile Chrome on its last tab and shared Chrome only after its final context. Handle concurrent clears. [Checks](../docs/internals/browser-sessions.md#browser-cleanup)

Retire when: upstream closes its profile and shared contexts with their last tab, including a clear that serializes with a pending close.

### screen-recording-video

**UI** · Record screen or window at 60 fps with source switching, pause and attachment handling; give agents bounded video evidence. [Checks](../docs/internals/composer.md#recording)

Retire when: upstream ships equivalent recording and agent video input.

### snapshot-overlay

**Retired** · Overlay retired. SnapShots off by default; enabled captures go to the main draft. Never restore the overlay window, shortcut, session or helper. [Checks](../docs/internals/composer.md#capture-destination)

Guard: never restore the retired overlay.

### device-composer

**UI** · Preserve the machined composer: slider, reasoning drum, machine and mode switches, docked strips, lit screen, model slots, shortcuts, sounds and responsive controls. [Checks](../docs/internals/composer.md#device-controls)

Retire when: the owner replaces the design.

### pi-blackhole-status

**UI** · Show Pi observational memory and native compaction progress in the device display, with truthful animation and no resurrected memory service. [Checks](../docs/internals/context-selection.md#memory-indicators)

Retire when: upstream ships an equivalent compaction indicator and animation.

### thread-usage-stats

**UI** · Show permission-scoped thread usage, cost and quota shares with honest estimates, provider and time-window boundaries. [Checks](../docs/internals/context-selection.md#usage-estimates)

Retire when: upstream reports per-thread spend and quota share.

### image-annotation

**UI** · Annotate from attachments or inline chips; persist geometry, carry notes into sends and remove them with their chip. [Checks](../docs/internals/composer.md#annotation)

Retire when: upstream ships equivalent image notes.

### project-themes

**UI** · Keep per-project light/dark theme gallery, crossfades and interface feel including composer finish, motion and audio. [Checks](../docs/internals/appearance.md#themes)

Retire when: upstream supplies per-project day/night gallery choices, feel controls and transitions.

### saved-icon-compatibility

**UI** · Resolve stored Lucide names across icon upgrades without breaking saved selections. [Checks](../docs/internals/appearance.md#icon-upgrades)

Retire when: upstream ships a persisted-icon compatibility path, or every saved name is migrated to a name the current package exports and the map is proven unused.

### web-client-customisation

**UI** · Keep thread paste/drag, cited selections, copy/run actions, settings search and autosave, agent hovers, raised selection, machine icons and alert choices. [Checks](../docs/internals/thread-navigation.md#interaction-checks)

Retire when: each control is independently superseded with Henry’s approval.

### model-maker-icons

**UI** · Show maker icons across harnesses and support inline model renaming without changing model identity. [Checks](../docs/internals/model-routing.md#maker-identity)

Retire when: upstream shows maker icons in multi-model harnesses and lets a model be renamed.

### usage-limit-cards

**UI** · Group windows by allowance; preserve per-card hide and restore controls. [Checks](../docs/internals/model-routing.md#allowance-cards)

Retire when: upstream groups an allowance's windows and lets a single card be hidden.

### mobile-fork-screens

Keep existing client compatibility for Forge, approvals and jj checkouts. No new mobile fork work. [Checks](../docs/internals/remote-access.md#shipped-screens)

Retire when: the corresponding server features retire.

### desktop-fork-build

**UI** · Ship an independent desktop build without the upstream update feed; preserve its identity and launch/install path. [Checks](../docs/internals/appearance.md#packaging)

Retire when: the fork stops shipping its own desktop build.

### fork-name

**UI** · Use T3 Peach consistently while preserving machine-readable identifiers and existing data. [Checks](../docs/internals/appearance.md#product-name)

Retire when: never (the fork's name).

### nightly-app-icon

**UI** · Keep Henry’s nightly dial artwork and platform variants. [Checks](../docs/internals/appearance.md#artwork)

Retire when: Henry drops the fork's own mark.

### fork-updater

Reconcile every selected update, including clean merges. Preserve cadence, assessment, safe claims, offline replay, receipt checks, staged install, recovery and reporting. [Checks](../docs/internals/verification.md#update-safety)

Retire when: not applicable while the fork exists.

### fork-guidance

Maintain this current register, ownership and proof with each difference. Separate measured performance from hypotheses. [Checks](../docs/internals/verification.md#guidance)

Retire when: not applicable while the fork exists.

### perf-persistence-reads

**UI** · Batch active and archived shell reads on readers. Keep traces, indexes, compaction and consumer safety; distinguish lower work from deferral. [Checks](../docs/internals/storage-and-recovery.md#persistence-read-paths)

Retire when: upstream ships equivalent reader routing, trace sampling and consumer-safe settled-history compaction (retire per item).

### thread-detail-expiry

**UI** · Expire eligible settled thread detail on maintenance, preserving messages, tool summaries, markers and honest client copy. [Checks](../docs/internals/storage-and-recovery.md#detail-expiry)

Retire when: upstream expires settled threads' detail with the same eligibility, marker and client copy.

### perf-secret-reads

Cache secret reads including misses and invalidate on writes, deletion or outside changes. [Checks](../docs/internals/storage-and-recovery.md#secret-reads)

Retire when: upstream caches secret reads or the relay stops reading secrets per event.

### perf-landing-refresh

Batch landing events and refresh each affected watched checkout only once per pass. [Checks](../docs/internals/workspace-delivery.md#refresh-cost)

Retire when: landing state no longer fans out per retained landing, or SlipJay watch is redesigned.

### perf-persistence-writes

Coalesce streamed provider writes with final flush. Preserve bounded commits, safe SQLite admission and recovery. [Checks](../docs/internals/storage-and-recovery.md#persistence-write-paths)

Retire when: upstream persists streaming text less often and stops writing one commit per event, and bounds its checkpoint gate.

### perf-markdown-blocks

**UI** · Stream independent Markdown blocks only. Fall back to whole messages for coupled content, preserving heading IDs, task offsets and ordering. [Checks](../docs/internals/appearance.md#markdown)

Retire when: upstream's renderer also preserves per-document heading IDs, whole-message task/source offsets and per-origin link handling, so the remaining renderer extensions can be removed.

### agent-process-ledger

Track provider and PTY process groups with provable identity, cleanup on exit and safe orphan recovery. [Checks](../docs/internals/storage-and-recovery.md#process-ownership)

Retire when: upstream records or watches every other provider process group it starts.

### dev-state-tooling

Extend Git worktree detection with secondary jj workspace detection and refuse ambiguous roots before selecting a shared dev home. Keep isolated ports. Preserve family-safe database migration. [Checks](../docs/internals/storage-and-recovery.md#development-state)

Retire when: upstream dev runner recognises jj workspaces.

### quiet-run-read-state

**UI** · Allow quiet success on the bound turn only. Keep failed or interrupted work visible and explicit unread reversible. [Checks](../docs/internals/agent-lifecycle.md#quiet-success)

Retire when: upstream supports successful-turn-bound read requests, explicit unread reversal, and quiet completion notification suppression on both clients.

### delegated-work-visibility

**UI** · Keep the composer subagent shelf as the waiting list, live rows with Stop and previews, ten-second holds, earlier rows and settled lip. Bubble descendant work and requests to sidebar. [Checks](../docs/internals/thread-navigation.md#waiting-panel)

Retire when: upstream surfaces a child's work and requests on its parent.

### subagent-return-chip

**UI** · One persistent live start card per child, ordered return and numbered follow-up chips outside folds. Preserve outcome vs live status, navigation, wake dividers and earlier substantial replies. A partly unknown batch keeps each known member's chip plus the notice's own plain row, which names the rest. An optional Appearance switch (default off) makes return chips open the child like upstream's notification link instead of jumping to its card. [Checks](../docs/internals/thread-navigation.md#timeline-rounds)

Retire when: upstream stops duplicating the subagent card for its notification; the direct-open switch goes with the chips, since upstream's link already opens the child. Trial: once Henry judges it, delete the mode he does not keep together with the switch: `openSubagentUpdatesDirectly` (contracts setting and patch), `SubagentUpdatesRow`, its search item and Restore defaults entry, and the losing branch of `subagentReturnTarget` and `useSubagentReturnAction` (keeping direct also drops the chip's card jump and highlight).

### session-tool-surface

**UI** · Keep one permission-scoped browser family and consolidated thread tools across session endpoints. Control listing costs and prevent authority leakage. [Checks](../docs/internals/delegation-policy.md#session-tools)

Retire when: upstream ships one browser tool surface with per-session lanes and a consolidated thread tool.

### run-interrupt-cause

**UI** · Persist and display the real interruption cause including user vs agent attribution, retaining legacy fallback. [Checks](../docs/internals/agent-lifecycle.md#interrupt-attribution)

Retire when: upstream records why a run was interrupted.

### ws-rpc-group-split

Keep upstream’s RPC prefix split and register Peach handler areas alongside it without changing wire names, coverage or permissions. [Checks](../docs/internals/remote-access.md#rpc-registration)

Retire when: Effect's `RpcGroup.toLayer` stops scanning the whole group, or upstream splits in the contracts and covers every fork group.

### voice-bridge

**UI** · Serve the loopback FluidVoice bridge with authenticated MCP access, streaming and non-streaming turns, login and recovery. [Checks](../docs/internals/composer.md#voice-input)

Retire when: T3 Code's own dictation works on the desktop and Henry stops asking from FluidVoice's notch, or upstream ships an OpenAI-compatible inbound surface.

### thread-transcript-export

**UI** · Export readable Markdown including child threads and verbosity choices from menu, header and palette, including read-only connections. [Checks](../docs/internals/thread-navigation.md#transcript-export)

Retire when: upstream ships a transcript export that covers sub-agent threads and the two verbosity options.

### mcp-orchestration-annotations

Keep MCP read/write annotations truthful for orchestration, task, queue and request operations. [Checks](../docs/internals/delegation-policy.md#tool-annotations)

Retire when: upstream annotates these tools equivalently.

### dpop-forwarded-proto

Verify HTTP and WebSocket DPoP against the signed HTTPS scheme behind the forwarding proxy. [Checks](../docs/internals/remote-access.md#forwarded-urls)

Retire when: upstream's `toURL` or its server middleware honours `x-forwarded-proto` for DPoP verification.

### claude-missing-transcript-resume

Treat missing Claude transcripts as unresumable. Start fresh with a full T3 history handoff. [Checks](../docs/internals/provider-sessions.md#claude-resume)

Retire when: upstream's Claude adapter treats a missing transcript as unresumable.

### pi-failed-switch-connection-replacement

Replace Pi connections after failed session switches, draining the old pump and clearing stale state. [Checks](../docs/internals/provider-sessions.md#switch-failures)

Retire when: upstream's Pi adapter replaces the connection on a failed `switch_session` or reopens the session on canonical resume fallback without breaking multi-thread providers.

### pi-out-of-turn-compaction

**UI** · Persist Pi compaction outside turns on the last run. Show the newest usage estimate even without a subscriber. [Checks](../docs/internals/context-selection.md#idle-reporting)

Retire when: upstream's Pi adapter reports out-of-turn compaction and the meter follows the newest usage report.

### pi-antigravity-compaction-warnings

**UI** · Suppress only known benign Antigravity preemption warnings during compaction. [Checks](../docs/internals/context-selection.md#preemption-warnings)

Retire when: `@estebanforge/pi-antigravity-bridge` stops emitting `warn` toasts for expected compaction preemption.

### pi-extension-status-banner-removed

**UI** · Keep Pi extension status off the composer banner stack without removing status data or displacing other banners. [Checks](../docs/internals/context-selection.md#banner-slots)

Retire when: upstream makes extension status opt-in, or Henry wants the status back in a place he chooses.

### claude-full-access-no-prompts

Set Claude’s extra skip-permissions environment flag only for already authorised full-access queries. [Checks](../docs/internals/provider-sessions.md#full-access)

Retire when: upstream sets the variable itself or offers a setting for it.

### bounded-decisions

**UI** · Keep bounded decisions with per-environment routing and optional delegation shadow with typed choices, rubrics, provenance, budget limits and invocation authority. [Checks](../docs/internals/decision-routing.md#decisions)

Retire when: upstream supplies equivalent shared decision semantics, bounds, provenance and invocation authorization.

### browser-decision-evaluation

Compare Jev, Luna and managed browser workers on identical synthetic journeys using independent fixture outcomes. [Checks](../docs/internals/decision-routing.md#journey-comparison)

Retire when: a decision-driven browser path ships and carries its own acceptance evidence, or the comparison is superseded.

### bounded-browser-tasks

Constrain browser tasks to declared steps, allowed origins and an isolated integrated tab. Preserve validation, evidence, redaction and cancellation. Hold the lease through quiescence before reuse. [Checks](../docs/internals/browser-sessions.md#bounded-browser-operations)

Retire when: upstream ships an equivalent bounded task capability, or managed agents stop using it.

### browser-script-runs

Run headless scripts in server-owned, isolated sessions across providers. Bound time and output, bind sign-in to the integrated owner and close only the run’s tabs. [Checks](../docs/internals/browser-sessions.md#script-runs)

Retire when: upstream ships a scripted browser lane every provider can reach, or Henry drops scripted agent browsing.

### browser-page-tools

Expose opt-in page WebMCP through one scoped list/invoke tool with navigation safety and limits. [Checks](../docs/internals/browser-sessions.md#page-tools)

Retire when: upstream ships WebMCP page tools for agents.

### ssh-launch-respects-boot-service

Wait for service-owned remote homes rather than racing another SSH-launched server. [Checks](../docs/internals/remote-access.md#ssh-startup)

Retire when: upstream's SSH launch waits for a service-owned home itself.

### unhandled-rejection-keeps-server

Log unhandled promise rejections without terminating unrelated agents. [Checks](../docs/internals/storage-and-recovery.md#rejections)

Retire when: upstream stops exiting on an unhandled rejection, or the server reports such rejections some other way.

### champion-journey-checks

Validate disposable Champion journey targets before opening a browser. Preserve checks, adversarial coverage, evidence and teardown. [Checks](../docs/internals/champion-reviews.md#journey-safety)

Retire when: Champions are removed, or Henry drops adversarial checks.

### shared-provider-setup

**UI** · Share provider setup only by opt-in. Keep disconnect, catch-up, whole-list concurrency, former-ID compatibility and machine-local credentials. [Checks](../docs/internals/model-routing.md#shared-configuration)

Retire when: upstream ships shared settings across environments, or Henry drops multi-environment use.

### stop-pauses-delegated-tasks

**UI** · Pause active delegated children on parent Stop. Keep paused identity, follow-ups and controlled resumption across restart. [Checks](../docs/internals/agent-lifecycle.md#parent-stop)

Retire when: upstream resumes delegated tasks after a stopped parent continues.

### saved-and-temporary-secrets

**UI** · Separate BWS from temporary secrets and storage from delivery. Keep durable handoffs and reuse receipts behind the saved-store adapter. Preserve metadata-only search, secure cards, lifecycle and one-use retrieval. [Checks](../docs/internals/decision-routing.md#secrets)

Retire when: upstream provides equivalent durable BWS lifecycle, temporary inventory and client management with the same disclosure and compatibility boundaries.

### pi-idle-compaction

Compact idle Pi context before declared cache expiry, accounting for warming and cancellation. [Checks](../docs/internals/context-selection.md#cache-expiry)

Retire when: upstream compacts idle Pi threads before their cache expires.

### pi-context-loadout

Measure actual first-request Pi context. Scope helper instructions, skills and tools without thinning leads. [Checks](../docs/internals/provider-sessions.md#pi-context)

Retire when: Pi or upstream gives helpers a role-scoped instruction and tool load of their own and records what a run was given.

### pi-native-mcp

Register per-thread native Pi MCP servers with scoped credentials, approvals and timeout. Preserve runtime command/inference through turns. [Checks](../docs/internals/provider-sessions.md#native-mcp)

Retire when: upstream moves its Pi extension onto Pi's own MCP, or Effect's MCP server streams progress for long calls itself (the heartbeat alone).

### antigravity-context-loadout

Scope Antigravity helper profiles, instructions and skills per launch. Distinguish estimates from observed context. [Checks](../docs/internals/provider-sessions.md#antigravity-context)

Retire when: agy takes instruction and skill selection per session, or T3 can read agy's composed prompt.

### usage-only-providers

**UI** · Check usage-only accounts for sign-in and limits but never select them for model work. [Checks](../docs/internals/model-routing.md#usage-only)

Retire when: upstream can read a provider's usage without making it selectable for model work.

### warm-thread-start

**UI** · Prepare project drafts, workspace and provider before first send, without a synthetic turn. Cancel and release safely. [Checks](../docs/internals/workspace-delivery.md#draft-preparation)

Retire when: upstream prepares a thread's workspace and provider before its first message.

### pi-bolt-updates

**UI** · Check and update Pi-Bolt as itself, separately from extensions and stock Pi. [Checks](../docs/internals/provider-sessions.md#wrapper-maintenance)

Retire when: upstream checks Pi wrappers and Pi packages itself.

### pi-bolt-google-ai-ultra-catalog

Hide unusable Google AI Ultra models on Pi-Bolt when client credentials are incomplete. [Checks](../docs/internals/provider-sessions.md#google-eligibility)

Retire when: Pi-Bolt's own discovery excludes models it cannot derive auth for, or Henry registers a Pi-Bolt Google OAuth client and sets both variables.

### antigravity-user-tooling

**UI** · Link the user’s Antigravity servers, hooks, plugins and agents into profiles without losing personal configuration or breaking isolation. [Checks](../docs/internals/provider-sessions.md#personal-tooling)

Retire when: upstream links or passes the user's own Antigravity MCP servers, hooks, plugins and agents and lets an instance choose its agent.

### sidebar-thread-row-indicators

**UI** · Show a row's machine only when it runs off the primary environment or projects span environments; branch, worktree and central truncation are upstream's own row layout. [Checks](../docs/internals/thread-navigation.md#row-metadata)

Retire when: upstream's row hides the machine on single-environment rows.

### vanilla-ui

**UI** · Vanilla UI opts into stock styling without overwriting saved choices. Default to Peach and restore it on exit. [Checks](../docs/internals/appearance.md#vanilla-mode)

Retire when: the fork stops carrying a custom UI layer.

### sidebar-separate-spaces

**UI** · Keep device-local Separate space per project group, scoped sidebar navigation, search and settlement. [Checks](../docs/internals/thread-navigation.md#spaces)

Retire when: upstream ships per-project sidebar spaces.

### pi-replay-fixtures-luna

Keep live Pi replay transcripts and Luna model selection consistent with thinking and usage assertions. [Checks](../docs/internals/verification.md#pi-transcripts)

Retire when: upstream records its Pi fixtures with a model that streams thinking and usage the way these assertions expect, or the fork has an OpenRouter key.

### pi-stderr-tail-logging

Drain and redact a bounded 4 KB Pi stderr tail on unexpected stdout closure. [Checks](../docs/internals/provider-sessions.md#diagnostics)

Retire when: upstream logs a bounded, redacted Pi stderr tail on unexpected stdout closure.

### thread-hygiene-banner

**UI** · Show dismissible fresh-handoff guidance after 20 human turns or two compactions since clear on top-level threads. [Checks](../docs/internals/composer.md#fresh-context)

Retire when: upstream ships a built-in long-thread / fresh-handoff composer reminder.

### owner-wait-age-reminder

**UI** · Remind once after 15 minutes of owner wait, persisting the optional timestamp without changing old wire semantics. [Checks](../docs/internals/agent-lifecycle.md#reminders)

Retire when: upstream introduces an equivalent owner-wait reminder mechanism.

### fork-touchpoint-ratchet

Gate upstream source and test touchpoints by added plus deleted lines in the physical checkout, including aliased roots and secondary jj workspaces. Keep new fork tests separate; don’t expand caps to pass a merge. [Checks](../docs/internals/verification.md#touchpoints)

Retire when: fork is retired.

### dependency-stack

Keep dependency pins, lockfile, patches and read-only Effect/Alchemy snapshots coherent with adapter and build APIs. [Checks](../docs/internals/verification.md#dependency-updates)

Retire when: upstream tooling supplies a coherent stack with equivalent runtime support.

### migration-lineage

Preserve released migration numbers, names and aliases. Insert Peach slots beside upstream’s list. Check Peach blobs against the shipped lock and upstream against its own merge base, even on clean merges. Prepare append-only registrations after the Peach tail; review runtime changes separately. [Checks](../docs/internals/verification.md#replay-compatibility)

Retire when: all deployed histories can replay the upstream manifest unmodified.

### translated-catalogs

**UI** · Regenerate translated catalogs and theme outputs from source. Do not resolve collisions by losing Peach copy. [Checks](../docs/internals/appearance.md#translations)

Retire when: generated outputs no longer differ.

### shipped-client

Opt in to incompatible wire additions per connection; downgrade for shipped clients using the frozen decoders. [Checks](../docs/internals/remote-access.md#capability-negotiation)

Retire when: all supported shipped clients decode the native shapes.

### session-renewal

Never replace a session revoked during renewal. [Checks](../docs/internals/remote-access.md#session-renewal)

Retire when: upstream renewal checks the replaced session atomically.

### terminal-read

Read only the calling thread’s terminals, plain text tail, newest by default. Keep selection, truncation and line limits. [Checks](../docs/internals/storage-and-recovery.md#terminal-output)

Retire when: upstream exposes equivalent thread-scoped terminal reads.

### non-git-context

Suppress PR instructions outside Git. Preserve scratch handling and in-place workspace moves. [Checks](../docs/internals/workspace-delivery.md#scratch-projects)

Retire when: upstream supports non-Git sessions and equivalent moves.
