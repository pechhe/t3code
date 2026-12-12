# T3 Peach

Henry's fork of T3 Code: Node WebSocket server, provider runtimes, hosted and local web, Electron desktop and upstream mobile clients. Global policy owns permissions, review, SlipJay delivery and release. Track maintainer work in Weave Forge (`slipjay.json`); GitHub Issues are read-only history. Keep plans, notes and scratch outside the checkout.

## Verifying

- Read [focused verification](docs/operations/testing.md) first. Use `vp test run <files>` and package `vp run typecheck`; never run repo-wide checks unless asked. SlipJay owns the gate. Before an authorised push outside SlipJay run `vp run check:changed`.
- For tests read [testing](docs/internals/15_testing.md), including async draining and real-app scenarios (`vp run scenarios:prove`). No sleeps or polling. There is no web Vitest browser lane: test logic beside the module and verify rendered behaviour in the client. Browser tests use the server's pinned chrome-headless-shell, not a Playwright download.
- Before changing the product's model-facing text (instructions, MCP schemas and descriptions, generated titles), read [evals](evals/README.md) and run the matching evaluations. For a model behaviour bug add a case that fails before the fix.
- Visible UI: the primary agent runs [test-t3-app](.agents/skills/test-t3-app/SKILL.md) after integration, not helpers. Inspect the flow headlessly on this machine without asking, using Replay (dev) unless a real provider is essential. Show screenshots instead of a preview link unless motion matters or Henry wants to try it. Apply the global design approval loop. No wider browser or desktop permission is granted.

## Where code lives

Read the matching [internal guides](docs/internals/) before changing an area (numbers are filename prefixes):

- `apps/server`: WebSocket orchestration (`Orchestrator` → `EventSink` → `EffectWorker`). Glossary and architecture **00–01**; Effect services **02** and `.repos/effect/LLMS.md`; providers and ACP **03**.
- Auth, MCP, guests, assets **04** and [security](SECURITY.md); remote, peer and previews **05**; Connect/relay **06**; updates and recovery **07**; telemetry **08**.
- `packages/client-runtime` (shared connection and sync) **09**; `apps/web` (React/Vite, wrapped by `apps/desktop`) **10**; upstream mobile **11–13**; translations **14**; tests **15**; performance **16**; scripts **17**.
- `packages/contracts`: Effect/Schema wire definitions, not business logic. `packages/shared`: runtime utilities via subpaths, no barrel. `.repos/` is read-only reference material, never edit or import it.

### Documentation

Keep internal docs for durable decisions, cross-cutting constraints and traps, not inventories or change logs. Update stale guidance in place. Use `docs/operations/` for maintainer runbooks, `docs/user/` for user tasks. Use short comments only for non-obvious constraints. Prefer inference to `any`.

## Traps and invariants

- Never kill by pattern. Stop only a PID captured at spawn or your port's owner from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is this workspace.
- `~/.t3/userdata` is live. Never write, clean or serve from it. Refresh a **copy** of `statev2.sqlite`, never a symlink or `state.sqlite`. Copy settings or secrets only if required.
- Before dev servers or fixtures read [development](docs/operations/00_development.md). Wait for a live `.t3/setup-running` PID; run `vp i` if no setup marker exists. Keep servers and builds attached to your shell unless asked; use harness stop, not SIGTERM to `vp`. Never set `VITE_HTTP_URL` or `VITE_WS_URL`: Vite proxies same-origin requests for remote clients. For `vp run dev --share` give the user the full `pairingUrl:` privately; never open it or configure Tailscale manually.
- Keep transports thin: Effect services with `Effect.fn("Service.operation")`, pure orchestration, adapter-specific complexity at the edge. Expose user actions through services for MCP and schedules. Client mutations use `createEnvironmentRpcCommand`, `CLIENT_GUARDED_RPC_SCOPES` and `permissionAtom`; the server enforces access. Raw RPC clients stay in `rpc/`.
- Web primitives own their styles. Derive in render, act in handlers, reserve React effects for external sync and explain any state-sync lint exception. Avoid continuous repaint, costly lists and oversized WebSocket payloads.
- Before finishing frontend work account for applicable entry points (chat, settings, palette, keys), web and desktop, provider adapters, reverse actions, wire compatibility, local/remote/tunnel and multiple devices/environments. Translate UI copy (`vp run i18n:generate`, `vp run i18n:check`; also marketing where applicable). Check docs.

## T3peach fork

`pechhe/t3code` lands linear commits on `t3peach`; only upstream nightly merges join histories. Prefer upstream implementations. Before substantial features, behaviour, performance or wire changes read [fork policy](fork/README.md). Update the matching [difference](fork/differences.md) in the same change; separate measured performance from hypotheses.

Henry uses the official mobile app. Don't build fork features in mobile or require a mobile verification pass. Preserve [shipped client compatibility](fork/README.md#making-a-fork-change); keep `apps/mobile` type-checking with minimal edits when shared contracts or runtime change.

No PR unless explicitly requested. For external proposals follow [CONTRIBUTING.md](CONTRIBUTING.md) and Ideas discussions; for authorised PRs check the [forge mirror](docs/operations/00_development.md#forge-mirror-optional) and follow [PR procedures](fork/pull-requests.md). This never overrides SlipJay.

After landing use [t3-fork-install](.agents/skills/t3-fork-install/SKILL.md) without asking. Refresh any pending staged build to include the landing. Never quit Henry's app for him. Distinguish landed, staged and installed.
