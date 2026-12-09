# Pi

Run your existing [Pi](https://pi.dev) (**1.0.4+**, Node.js **22.19+**) installation in T3 Code while keeping Pi's models, auth, extensions, skills, and native session history.

## Set up Pi

1. Install Pi on the server machine (via Pi's installer or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`).
2. Run `pi` and `/login` in a terminal on the server (over SSH for remote hosts, or set your model provider's API key in the Pi instance's environment variables).
3. Open **Settings → Providers**, enable **Pi**, and refresh. Set **Binary path** if `pi` isn't on `PATH`.

- In **Launch arguments**, `--provider` must be paired with `--model`. Flags that alter Pi's execution mode or session selection are rejected because T3 Code manages them.
- Update installer-managed Pi with `pi update`, or via your package manager (e.g. `nix profile upgrade pi`).

## Features and extensions

- **Models, thinking & speed**: Discovers Pi models, thinking levels, and `serviceTiers` (exposed as a speed picker).
- **Native sessions**: Resume, rollback, and same-instance forks use Pi's native session files; switching providers uses a [portable handoff](./portable-handoffs.md).
- **Skills & extensions**: Pi user and trusted project skills appear in `$`. Extension `select`, `confirm`, `input`, and `editor` dialogs render in the composer, and notifications appear in the activity log. The web client does not surface the status text extensions publish near the composer.
- **Idle compaction**: With **Compact idle threads** set to **Before the cache expires (beta)**, an idle Pi thread above 60K tokens compacts once its prompt cache has expired (using the cache lifetimes and `cacheWarming` setting Pi reports, so it never cuts a warm cache short). Models that report no cache lifetime, such as Antigravity and OpenAI Codex, compact after 30 minutes idle. **When you return** does not apply to Pi.
- **Subagents**: T3 Code's `delegate_task` creates full child threads; Pi's example `subagent` extension also displays task progress/results (read-only).

## Permission modes

- **Supervised**: Asks before commands, file edits, and extension tools (reads proceed).
- **Auto-accept edits**: Allows verified workspace edits by Pi's built-in edit and write tools. Other edits, commands, and extension tools ask for approval.
- **Full access**: Allows all tool calls without prompts.

**Auto** is not supported (behaves as Supervised). Changing modes restarts the Pi session and resumes the same conversation. Note that permissions govern Pi tool calls—not an OS sandbox.

## Manage Pi accounts in Settings

**Settings → Accounts** lists every credential Pi holds on the environment, grouped
by who sells it, each under its own Pi provider ID with its sign-in status and, where the provider
reports one, its remaining quota. **Add account** saves an API key or opens the provider's sign-in;
when T3 Code runs on another machine, paste the address your browser lands on after signing in into
the form. Keys are write-only: T3 Code never shows one again. Removing an account deletes its
credential from Pi, so new threads and terminal `pi` stop using it; threads already running finish
first. API-credit accounts take a monthly budget, so their remaining credit shows beside them.

Some Pi packages switch between several logins behind one provider when one runs out. Settings shows
**Separate logins** for them: each login gets its own provider ID, so T3 Code can choose between
them, and models and favourites that named the shared provider move to the first login.

## Several accounts for one model

Each Pi sub-provider is its own account, so the same model on two Claude subscriptions, OpenRouter
and a native Claude instance appears once in the model picker and runs on the first of them in your
order. See [One model on several accounts](usage.md#one-model-on-several-accounts).

## Troubleshooting

- **Untrusted project folder**: If Pi skips project extensions/skills/MCP, run `pi` in that folder on the server (with the same `PI_CODING_AGENT_DIR` if set), run `/trust`, and start a new thread in that worktree. Add `--no-approve` to launch arguments to keep project files disabled without the notice.
- **T3 Code tools missing**: T3 Code's tools reach Pi through Pi's built-in MCP support. Check that it is on (**Built-in → mcp** in `pi config`, and no `--no-mcp` in the launch arguments) and that no other extension replaces it. If a thread warns that a server in an `mcp.json` replaces its own, rename or remove that server (`t3-code`, or the name of one of the thread's connections such as `weave`).
- **Discovery fails**: T3 Code keeps Pi usable with `Pi default` so an interactive session can handle startup prompts.
- **Context window**: Enable **Settings → Appearance → Thread details → Context window** (some model providers report usage only after the first reply completes).
