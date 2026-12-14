# Remote access

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Links

- Link/unlink environments in both directions from Settings; short-lived read-only peer sessions renewed; search/list/read threads across environments; attach linked threads in the composer. A peer link may also call the Champion list, details and learning reads, and pass on a learning contribution for an orchestrating thread it authenticated; every other tool stays closed to it. A link with thread access may also run `agent_roles` against a named project here and delegate a managed role, which this environment resolves under its own policy: that widens what a linked environment may start here to the roles this policy grants, within the link caller's mode.
- **Across the link.** A thread in a linked environment can be watched (`t3_thread_watch_status`, read-only, in `PEER_THREAD_TOOLS`; see thread-watches), a moved thread carries its waits (see thread-handoff), and Champions are listed, read and acted on from any linked environment: writes and forwarded approvals cross only a full-access link, never a read-only peer session.

- Directory reads stop at the receiving machine for both legacy and full links. An omitted or all-machines list/search includes only its local page. Refuse a third target before forwarding, including the generic read dispatcher. Direct callers still query linked machines.

Check: `PeerEnvironments.test.ts`, `ThreadDirectory.test.ts`, `PeerForwarding.test.ts`.

## Simulators

- Local and SSH device inventories include available iOS simulators before first use; normal boot, streaming and agent-control paths work without a manual Xcode step. Supplemental discovery preserves the hub's session restrictions and existing devices when it fails. Installing missing platform tools after connection is detected without reconnecting.

Check: `DeviceHubOperations.test.ts`, `LocalDeviceHost.test.ts`, `SshDeviceHost.test.ts`.

## Moving threads

- On top of upstream peer handoff stack, web "Continue elsewhere" dialog and mobile handoff UI, keep:
- **`wrapsUp`/`wrapUp`:** a thread whose app-owned delegated tasks are still working moves once they wrap up (`pending` with optional `wrapUp`), asks each task (including newly delegated ones) to finish cleanly, times out after 10 minutes, carries upstream subagent reports (finished tasks whose results the move holds do not count as still working), and tells tasks to carry on if cancelled; options RPC reports optional `wrapsUp`.
- **`stopTurn`:** on the device composer (`DeviceEnvironmentSwitch` / `ThreadMoveDialog`), a mid-turn thread can stop its turn and move once the run ends (refused while messages are queued behind it).
- **Waits move with the thread:** optional `parkedWaits`, `ownerWait` and `pullRequestWatches` travel in `t3_thread_import`, get noted in `continuationPrompt`, are recreated on arrival with idempotent command ids, and are ended on the source only after arrival; `moveBlocker` refuses active background commands, landings or arc runs while allowing delegated tasks to wrap up.
- **SlipJay / jj workspaces & resend reuse:** `WorkspaceProvider.contains` accepts jj workspaces; `HandoffGit` packs a colocated jj workspace's latest change (it refreshes jj, then takes jj's `@-` as the tip, since jj 0.46 leaves git HEAD behind when another workspace rewrote it) and applies a move as a new jj change on the tip; `HandoffImport` allocates the SlipJay workspace to the moved `threadId`, so a resent import adopts it. A non-colocated jj workspace with no git checkout cannot be packed.
- **`byAgent`:** preserves per-agent attribution in `importedHistory.ts`; check manually.

Check: `ThreadHandoff.fork.test.ts`, `handoffWrapUp.test.ts`, `HandoffGit.fork.test.ts`, `HandoffImport.fork.test.ts`, `WorkspaceProvider.test.ts`, `ThreadWatch.test.ts`, `useThreadActionMenu.test.ts`.

## Shipped screens

- Forge item/header and sheet; release approval card; Jujutsu checkouts shown instead of "Not a repo"; experiments and delegation settings entries; agent browser setting; a project's name saves when editing ends or the screen closes, where upstream shows a Save button.

## RPC registration

- Keep upstream’s prefix split in `wsRpcAreas.ts`. Each method belongs to one handler area within its half or to one independent Peach layer. Only `WsRpcGroup` serves the socket. Apply instrumentation outside scope authorization, and keep each area small enough for Effect to infer its actual layer requirements.

Check: `ws.test.ts`, `wsRpcAreas.test.ts`, `RpcAuthorization.test.ts`.

## Forwarded URLs

- DPoP proof verification, on HTTP requests and WebSocket upgrades, compares against the request URL with its scheme upgraded to https when `x-forwarded-proto` says https, never downgraded. The MCP OAuth metadata uses the same helper.

Check: `forwardedUrl.test.ts`, `EnvironmentAuth.test.ts`.

## SSH startup

- When a user service owns the default T3 home — `t3code.service` naming this home in `T3CODE_HOME`, active, activating or enabled, or the `com.t3tools.t3code.service` launch agent loaded — the launcher adopts a live managed server another SSH alias recorded first, and otherwise waits up to 30 s for that service to publish a live server and adopts it as `external`; if it never appears, the launch fails with "Retry the connection in a moment; no second server was started" and starts nothing. A host without such a service launches its own server exactly as before, and a unit installed for a different T3 home does not block a launch. A healthy service is still adopted through the runtime file first, untouched.

Check: `tunnel.test.ts`.

## Capability negotiation

- Verify shippedClientCompatibility.test.ts against frozen settings, shell and item schemas for each incompatible addition. Additive optional struct keys only without capability negotiation.

## Session renewal

- Exercise revoked replacement and ordinary renewal in SessionStore.test.ts.
