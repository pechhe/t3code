# Provider sessions

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Hybrid VCC

- Settings → Providers shows a **Hybrid VCC** section on a Pi provider card only when `vcc-hybrid` is enabled in Pi's `packages` or `extensions`. It reads and writes `vccHybrid` directly in the Pi instance's `settings.json` under T3's shared Pi settings lock (`.t3-compaction.lock`) with no duplicate copy in T3 settings: compaction model (Pi model picker plus reset to session model), compaction effort (`Session effort` or `off`–`max`) and recall reranking (`recallRerank !== false`). Unrelated `settings.json` keys and low-level `vccHybrid` tuning fields (`budgetTokens`, `toolResultMaxChars`, `toolCallMaxChars`, `deltaUpdates`) are preserved verbatim, and invalid `settings.json` is left untouched. Separating a Pi account via `movePiSettingsProvider` rewrites `vccHybrid.model` if it named the retired provider ID. `piVccHybrid.get` requires `orchestration:read`; `piVccHybrid.update` requires `providers:manage`.

Check: `vccHybrid.test.ts`, `PiVccHybridService.test.ts`, `RpcAuthorization.test.ts`, `PiVccHybridSection.logic.test.ts`.

## Claude resume

- `resumeThread` fails, so `ProviderTurnStartService`'s existing `provider_resume_fallback` starts a fresh session with a `full_thread_summary` handoff from T3's own history, when no `<session>.jsonl` is in any project folder of the config folder this instance's CLI uses (`CLAUDE_CONFIG_DIR`, else `~/.claude`), including when that folder has no `projects` folder; a copy in another account's folder counts as missing. Any other read error (permissions, I/O) leaves the resume to the CLI. A live query that holds the native thread still resumes natively, and a transcript with a conversation resumes natively. No second recovery path.

Check: `ClaudeAdapterV2.test.ts`, `ProviderTurnStartService.test.ts`.

## Switch failures

- After an uninterrupted `switch_session` failure (`PiRpcError` or `PiRpcTimeoutError`), `PiAdapter` terminates the old Pi connection, waits for its pump to finish, clears any extension statuses published during the failed switch without emitting `"error"` or `"stopped"` session status, and immediately spawns and starts `startPump` on a replacement connection so subsequent `ensureThread`, `resumeThread` retries, or `rollbackThread` calls run on a live Pi process while the original resume error propagates. Interrupted switches and non-switch lifecycle failures still retire the runtime.

Check: `packages/provider-pi/src/server/adapter.test.ts`.

## Full access

- A Claude query that skips permissions (full access) runs with `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` on top of its environment (the SDK replaces `process.env` with `env`, so the base is carried over). Other modes are unchanged. Needs a Claude CLI that reads the variable (2.1.318 or later); an older CLI ignores it and keeps asking.

Check: `ClaudeAdapterV2.test.ts`.

## Pi context

Exercise `evals/mcp-tool-use/cases/pi-context-loadout.ndjson` separately; unit tests do not establish model behaviour.

- The injected Pi extension reports, once per run, what Pi composed for the first request (prompt characters, each instruction file's path and size, the skills listed, the declared tools' count and characters) and the run's setup record keeps it as the optional `composedPrompt`.
- A delegated task whose role is not `lead` loses everything from a `<!-- lead-only-below -->` line in an instruction file; every such helper's skills index, an implementer's included, keeps only skills inside its working directory and outside the agent-config root (scouts, advisors and browsers get none); an instruction file reaching the prompt under two paths is kept once, under its real path so its relative links resolve.
- A `tool_search` whose query only names tools (space- or comma-separated, `+` allowed) asks for exactly those, and any other call for at most three, whatever limit the model passed.
- A top-level thread and a delegated `lead` start with `agent_roles`, `delegate_task`, `task_status`, `watch`, `ask_advice`, `request_secret` and `t3_thread_update` declared; an implementer or reviewer with `ask_advice`, `request_secret`, `task_status` and `watch`; a scout, advisor or browser, which never owns child tasks, with only `ask_advice` and `request_secret`. Without Pi's `tool_search` or `codemode` every listed tool is declared, these included, since nothing else could reach them.
- The role policy's optional `hiddenTools` patterns keep matching T3 tools out of every agent thread's catalogue.
- A `delegate_task` follow-up needs no `task`. Pi gets the per-turn runtime block (`buildRuntimeInstructions`: file links, multi-folder `<workspace_folders>`) like every other provider: each non-continuation turn the adapter sends a JSON object `{runtime, feedback}` as the argument of the `t3-runtime-instructions` extension command, only after `get_commands` lists it as an extension command (at the injected extension's path when Pi reports one; a same-named prompt template does not count), since a process without the extension would take it as a user message.
- The probe is cached per Pi process only after a successful answer; a failed one is retried next turn. `runtime` is built with feedback off and carries no model, effort or PR-linking block; `feedback` is the turn's `t3_feedback` line.
- The extension appends the latest block to its prompt with or without T3's MCP, except for browser helpers, whose prompt stays minimal, and adds the feedback line only while `t3_feedback` is registered in that process, checked each turn (not with `--no-mcp`, missing credentials, a failed MCP connection or an empty tool list).
- **Limits.** The hidden list is read when the environment starts, so a change takes effect on restart; turning feedback on mid-session reaches Pi from its next session, since T3 omits `t3_feedback` until then; only Pi's parent text drops a hidden `create_threads`, other providers' text still names it.
- Preserve the lead-only marker agreement with agent-config. Measure declared and deferred tools separately; run model-facing cases before changing instructions.

Check: `piT3Extension.test.ts`, `packages/provider-pi/src/server/adapter.fork.test.ts`, `mcpInjection.test.ts`, `RunSetupRecorder.test.ts`, `HiddenTools.test.ts`, `SessionToolListings.test.ts`, `ManagedFollowup.test.ts`, `agentPolicy.test.ts`, `AgentPolicyService.test.ts`, `pi-context-loadout.ndjson`.

## Native MCP

- A Pi thread's `t3-code` server and each agent server (such as Weave) reach the model through `pi.registerMcpServer` with the thread's own credentials and a 30-minute timeout; their tools are named `mcp__<server with - as _>__<tool>`. Exposure follows what can reach undeclared tools: `deferred` with Pi's builtin `tool_search`, else `codemode` with Pi's builtin codemode (not opted out with `-codemode`), else `direct`; a top-level or lead thread keeps `agent_roles`, `ask_advice`, `delegate_task`, `request_secret`, `t3_thread_update`, `task_status` and `watch` direct, and a helper keeps `ask_advice`, `request_secret`, `task_status` and `watch` direct (keeping `t3_thread_update` off helpers).
- A same-named server in the user's or a trusted project's `mcp.json` wins inside Pi, so the extension reads those files, warns on the thread and gives that server's tools no automatic approval. Read-only launches keep Pi's MCP on when T3 or agent tools are allowed and rely on the `--tools` allowlist; they add `--no-mcp` only otherwise.
- The command guard and the run-setup report are control calls, not model tools, and go to T3 through a small JSON-RPC client in the extension. Some models refuse recursive schemas (Weave's `CrmFilter`), so `before_provider_request` cuts each `$ref` loop in a request's tool schemas. T3's MCP server advertises each tool's result schema with its top-level fields only (see managed-delegation's result declarations), and streams `notifications/progress` at least every 30 s to a `tools/call` that carries a progress token, so Node's undici (cut at 300 s) and Bun (about 356 s) keep long calls; a call without a token gets the same JSON as before.
- **Persistent inference.** Keep the per-turn runtime command from Pi's `adapter.ts` to `piT3Extension.ts`. Only explicit `appThread.persistent` on `openai-codex/gpt-6.3-astra` uses Codex 0.177.4's Persistent wire effort: `turn_start` arms one `before_provider_request` rewrite of top-level `reasoning.effort` to `disabled`. Strip conflicting effort updates from `configuration_update` input items, preserving unrelated fields. Never remap Max, alter credentials or leak into helpers, compaction, cache warming or other models. Other models retain T3's mode. Retire this hook when upstream Pi can apply the same request-scoped override natively.
- **Updating from upstream.** Upstream changes to `mcpExtensionSource.ts` merge cleanly but do nothing in the fork. The updater ports into `piT3Extension.ts` any that change model-facing instructions, permission or approval hooks, skill or context handling, service tiers or the provider-request hook; client, transport, schema and alias changes have no counterpart. Names upstream exports from that file (`PI_T3_MCP_EXTENSION_FILENAME`, the URL, bearer, runtime-mode and extension-path environment names, `PI_T3_SERVICE_TIER_COMMAND`, `PI_FILE_CHANGE_TOOLS`) stay imported from it.
- Check 400s calls with progress every 30s on Pi-Bolt and Node Pi, clash warnings, approvals, tool sizes, multi-provider calls and resumes. Verify Astra enable, manual compaction and disable in one session: Max selection unchanged, no conflicting updates.

Check: `packages/provider-pi/src/server/adapter.fork.test.ts`, `piT3Extension.test.ts`, `mcpInjection.test.ts`, `McpForkToolRegistration.test.ts`.

## Antigravity context

- A delegated task whose role is not `lead` (an unknown role counts as a helper, as for Pi) launches `agy` with `--gemini-dir` pointing at a per-launch helper profile, `h/` inside the launch's runtime temp directory (removed with it, swept at driver start).
- Every entry of the instance profile is a link (so the OAuth token, sessions and the user's MCP servers, hooks, plugins and agents are shared and agy's session logs stay where T3 watches them) except `AGENTS.md`/`GEMINI.md`, which are copies cut at the `<!-- lead-only-below -->` line, and `config/skills`, `antigravity-cli/skills`, which hold links to the individual skills outside the agent-config root (none for `scout`, `advisor` and `browser`; a `browser` keeps only the agent-config `AGENTS.md`).
- A top-level thread and a `lead` use the shared profile unchanged.
- Each run's setup record gets `composedPrompt` as for Pi: the instruction files of the profile agy was launched with (so trimmed sizes), the custom agent's file (`config/agents/<agent>.md`), the skills listed, and the characters of T3's appended system prompt; `tools` is zero because agy's own prompt and tool declarations are hidden from T3.
- It is reported at each prompt and the first report for a run wins.
- **Limits.** The working directory's own `AGENTS.md`/`GEMINI.md` and its `.agents/skills` are read by agy itself and are not trimmed. T3 disables agy's native `start_subagent`, so no native sub-agent inherits or escapes the helper profile. The first turn's input tokens are not attached; usage already lands on the provider turn.

Check: `antigravityHelperProfile.test.ts`.

## Wrapper maintenance

- A Pi instance whose command resolves to Pi-Bolt (`pi-bolt` or `.pi-bolt` in the path) compares Pi-Bolt's own `--version` with the `pi-bolt` npm release, and checks each unversioned `npm:` package in its agent directory's `settings.json` against the registry. Anything behind makes Pi's advisory `behind_latest` with a message listing each item, so the sidebar update button, the Update dialog and Pi's card offer one action, run with the instance environment (its `PI_CODING_AGENT_DIR`): `pi-bolt update --all` when Pi-Bolt's installer put it there, otherwise the package manager's install of `pi-bolt` followed by `pi-bolt update --extensions`, because Pi-Bolt refuses to replace a package manager's copy and `update --all` then exits 1. After the update the runner re-checks the same way: `succeeded` only when nothing is behind. Pi's core version still drives compatibility; a wrapper's release numbers are never rated against the core policy (neither `latestVersionStatus` nor the runner's pre-update check), and a wrapper's update counts as done only when the fresh check returns `current`; a package whose registry lookup fails leaves the advisory `unknown` unless something else is behind. Node Pi keeps upstream's check; git and local packages, ranged and pinned npm specs, and project-scope packages are not checked.
- The advisory also lists each item in the additive optional `components` (name, both versions and `notes`: one line per changelog entry between them, read from the release's `CHANGELOG.md` through jsDelivr and cached with the latest versions), which the Update dialog shows under the machine table.
- The sidebar update control opens that dialog by itself once for each release it has not shown on this browser (`t3code:update-prompt-seen` in local storage, marked when the dialog closes or its update starts); the bottom-bar button still opens it.

Check: `packages/provider-pi/src/server/maintenance.test.ts`, `maintenanceResolver.fork.test.ts`, `providerMaintenanceRunner.fork.test.ts`, `providerCompatibility.fork.test.ts`, `updateEverything.logic.test.ts`.

## Google eligibility

- When the configured Pi binary's `--version` carries the Pi-Bolt marker and either client variable is missing or blank, Pi discovery excludes `google-ai-ultra` models from the catalog (so the picker, `orchestrator_capabilities`, pooled accounts and `agent_roles` never offer them); with both set, or under upstream Pi (whose own client Google approved), they stay. Explicit custom models are untouched.

Check: `status.fork.test.ts`.

## Personal tooling

- **Custom agent.** Henry wants Antigravity as light as Pi. agy 1.5.17 ignores `_meta.antigravity.disabledTools` for its built-in tools and only appends to the system prompt over ACP, but a custom agent (`~/.gemini/config/agents/<name>.md`, run with `agy acp --agent <name>`) replaces both: its body is the system prompt and `tools` lists the only built-in tools (measured on a one-line prompt: about 9,500 input tokens for the default agent, 2,500 for one with `run_command`). The instance setting `agent` (optional, empty for the default) adds `--agent` to every launch, and profiles link `config/agents`. Such an agent reaches ACP-supplied MCP servers, T3's `t3-code` included, only when its `mcpServers` lists them by name (`- name: t3-code`), and `config` servers with `inheritMcp: true`; T3's appended system prompt still applies.
- Each profile launch links `config/mcp_config.json`, `config/hooks.json`, `config/plugins` and `config/agents` to the user's `~/.gemini/config` entries that exist, replacing only the agy CLI's empty `mcp_config.json`/`hooks.json` placeholder and never a profile file with content, and removes the link when the user's entry goes; credentials stay in the profile. Windows links only `plugins` (file links need elevation). Text generation stays unavailable while the profile has any plugin, as it already is with MCP servers or hooks. A user MCP tool call asks permission like any non-read request, so a managed read-only task's runtime-policy disposition answers it as it does an edit or command.
- **Workspace move.** Agy ignores the `cwd` of `session/load`/`session/resume` and keeps running commands in the workspace a conversation was created in, so a thread rebound to a new SlipJay workspace failed every command in the removed one. `AntigravityAdapterV2` sets the opt-in `pinsConversationCwd` flavor flag: when `makeAcpAdapterV2` starts a new native session it records `conversationCwd` on the provider thread's `nativeMetadata` (the provider session record alone was not enough because a provider switch detaches it), and `ProviderTurnStartService` / `CheckpointRollbackService` forward it as `initialNativeThreadCwd`.
- When `initialNativeThreadCwd ?? resumeFromSession?.cwd` differs from the turn's cwd, `makeAcpAdapterV2.openSession` declines the load and takes the stale-session path to recover in a fresh native session with the context handoff; resumed conversations keep their recorded `conversationCwd` and legacy unrecorded ones stay unrecorded. Other ACP adapters are unchanged until shown to pin their cwd.

Check: `antigravityUserTooling.test.ts`, `AntigravityDriver.test.ts`, `AcpAdapterV2.fork.test.ts`, `ProviderTurnStartService.fork.test.ts`, `WorkspaceRebind.integration.test.ts`.

## Diagnostics

- Keep a bounded 4 KB trailing stderr buffer per Pi RPC process, drain stderr briefly on stdout closure, sanitize home paths and credentials (env secret assignments, Bearer/Basic/API-key headers, pairing/sign-in URLs, query tokens, common token prefixes), and log a warning (`Pi process stdout closed with stderr.`) with `exitCode` and `stderrTail` when non-empty. Keep `PiRpcError.detail` unchanged so secrets never cross into error messages or wire payloads.

Check: `rpc.fork.test.ts`, `packages/provider-pi/src/server/rpc.test.ts`, `packages/provider-pi/src/server/adapter.test.ts`.
