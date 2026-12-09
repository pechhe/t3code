# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **Pooled windows**: Each card is one allowance, with a row per window (5-hour, weekly, monthly) and a bar segment per account. Accounts count by plan size (Max 20x is twenty times a Pro account), so the pooled figure is what is left of your combined allowance, not an average of percentages.
- **Usage left**: In a thread, **Usage left** beside the composer shows each provider's tightest window (5-hour or weekly) added up across its accounts, so two Claude accounts can show up to 200%. It turns amber when you are spending faster than an even rate to the reset and reads **out** with a countdown when nothing is left. Accounts inside Pi are grouped by the service they sign in to; hide a row from the sliders button on the card.
- **Hide a provider**: Click the eye button beside a provider or service on **Usage → Limits**; hidden cards move to **N hidden** at the bottom of the page (kept on this device).
- **Pay-as-you-go accounts**: A Pi API-key account (such as OpenAI's or Anthropic's) shows what T3 has recorded it costing this month. Click **Set monthly budget** to compare that with a budget starting on the day you choose, or to correct the figure to what the provider's console says.

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

### One model on several accounts

When more than one account serves the same model (two Claude logins, Claude through Pi's
sub-providers, Kimi on OpenCode Go and OpenRouter), you can have T3 Code pick the account. Add the
model under **Model routing** in **Settings → Accounts** and the picker shows it once. Each model
sorts its accounts into **Primary**, for subscriptions, **Overflow**, for API credits and backups,
and **Not used**. Overflow is tried only when no Primary account can take the work. Primary either
tries the account whose longest usage window resets soonest first (**Soonest reset**, so an
expiring weekly allowance is spent before one with days left), or goes top to bottom (**Manual
order**). Overflow always goes top to bottom. A model you never arranged has every subscription
account in Primary. A pay-as-you-go account (an API key, such as OpenRouter's) is marked "pay as
you go" and stays unused on a model until you move it into a tier, as does an account that appears
after you arranged the model. Hiding a model on an account under **Settings → Providers** only
tidies the model picker; to stop a model using an account, move the account to **Not used**. A
model hidden on an account not known to be a subscription (such as API credits) is never used
there; moving it into a tier on this page
shows the model there again. Models only match
when their names do, so a dated release (DeepSeek V4.1 Flash 1017 beside DeepSeek V4.1 Flash) stays
separate: choose **Add account** on a model to count another model's accounts as this one, and
the **×** beside its name to separate them again. Pi's Antigravity
logins count as one account, because Pi already moves between them.

To give a pooled model your own name, hover it in the picker and choose the pencil, or press F2;
the name stays on that device, like other model names. Its star adds it to your favorites, where
you drag it into one of the first three places to put it on the composer slider.

Only models you add there are pooled. Every other model stays under each account exactly as it
would without pooling: pick the account in the model picker and the thread runs there, and reaching
a usage limit leaves it waiting on that account rather than moving it. The list starts with the
models you have favorited and the ones your delegation roles name; **Add model** offers the rest of
the models two or more accounts serve, and a model you remove goes back to running on the account
you pick.

A **Reserve** on an account, set beside it under **Accounts and credentials**, keeps its last few
percent of quota, or of an API key's monthly budget, for the models you allow into it. At or below
the reserve, only those models still use the account, down to 0%; every other routed model,
including one you add later, moves to its next account. With no model allowed, the account serves
only work pinned to it. Model routing shows each account as **Stops at 10%**, **Uses reserve** or,
once it is there, **Held for reserve**. An API key without a monthly budget has nothing to measure
a reserve against. When every account is used up or held at its reserve, a new turn is refused,
saying when the first account returns.

A new thread starts on the first account that can take it, and keeps that account while it can,
even on Overflow after a Primary account recovers, so its prompt cache keeps paying off. It moves
to the next account when its account crosses its reserve, runs out, or a turn on it fails on a usage
limit. A failure that names a reset holds the account until then. A rate limit or overload that
names none holds it for 2 minutes, then 10, then 30 after repeated failures. A newer usage reading
with room, or any turn that completes there, ends the hold. Each held account shows why and until
when, with **Try now** to use it again, in **Settings → Accounts** and on its card here.

To use one account on purpose, pick the model on that account: from the model's **Accounts** list,
your favorites or the slider. That thread stays there, even while the account is held or at its
reserve, and waits for its reset instead of moving. Only the pooled model's own row follows its order, and the
composer then shows the model's name rather than an account.
Delegation and scheduled tasks behave the same way: naming a provider instance pins it, naming the
model alone follows the model's routing. A role's models are routed models, so a subagent runs on
any of a model's accounts and is refused only when none can serve it.

A rate limit or overload moves a subagent to another account of its model, as a usage limit does.
With no other account, or after a connection error, it moves to its job's next model when there is
one; otherwise it tries the same model again after about 30 seconds, up to three times, before the
agent that delegated it hears the error.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.

## Choose when a thread compacts

The context bar under the composer shows how full the thread's context window is. The orange line on it marks where the provider compacts the conversation. It appears for Claude and Codex threads once the provider reports the size of its context window. Codex doesn't report where it compacts by default, so until you set a point its line is faint and sits at the top of the range.

- **Drag the line** to set this thread's own compact-at point. Hover for the exact size, or focus it and use the arrow keys (hold `Shift` for larger steps). Press `Escape` mid-drag to cancel. The range follows what the provider accepts for the model's context window.
- **A faded line** means the point is saved but the provider hasn't applied it yet. Claude applies it at the thread's next turn, or once background work running in the thread finishes; Codex applies it when the thread's session next starts or resumes.
- **Double-click the line** (double-tap on a touch screen) to reset a thread you moved it on. The thread follows the provider's setting again.
- **On a thread that already follows the provider**, double-clicking the line opens the provider's settings, where **Auto-compact after** sets the default for every thread.

Mobile doesn't have this control yet.

## Compare configurations on normal work

Open **Settings → Experiments** on the environment where your agents run and start a trial. A trial can compare a model and effort for one job, instructions added on Claude and Codex, or whether leads work inline first or delegate earlier. Your `~/.agents` checkout is not changed by a trial. It does not replay tasks or replace your defaults, and trials on the same job and projects cannot overlap.

Each variant applies at a set moment. A model trial applies when a helper is dispatched, and an instruction trial when the thread runs. A delegation-approach trial applies when a fresh thread linked to a Forge item starts, so work started without that link is not enrolled. Instruction trials add text to an agent's usual instructions; they do not swap a skill for another version.

Work keeps its variant through retries, follow-up rounds and restarts, and all of its rounds count towards that variant. Pause stops new assignments, Resume admits new work again, and Stop ends enrollment permanently. Existing assignments keep their settings through all three. Earlier rollover trials stay in the list with their results, read-only.

Results fill in as work finishes, from Forge findings and how they were resolved, landings, send-backs and run usage:

- **Confirmed blocker:** a blocking finding accepted for a fix.
- **False positive:** a finding rejected with a reason.
- **Sent back:** a Send back on the Spec, or for a helper, a further round on its work.
- **Problem after landing:** a later blocking finding or a repair on the same Spec within 14 days of landing.

A blank result is unknown, not zero: Forge could not be read, or the work has no Spec, as with a change review outside one. Each result says how many samples it covers. About 20 results per variant is a guide for when a comparison starts to mean something, not a statistical test. **Make the default** stops the trial. For a model trial it updates that job in Delegation; for other trials it records the winner and says what to change.

On mobile, open **Settings → Experiments** to inspect assigned variants and pause or stop enrollment. Create trials and compare results on web or desktop.

Reports preserve original thread links, incomplete telemetry and assigned versus actual model selections. Subscription token usage is not a monetary charge. Historical imports remain observational and are counted separately from randomized work.

Experiment reports list evidence episodes separately from outcomes. Agents can read their bounded, immutable bundles with `t3_experiments_read_evidence`, append evidence with `t3_experiments_record_evidence`, and record a versioned assessment with `t3_experiments_record_evaluation`. Follow pagination and missing-evidence markers. Bundles captured before context rollover was removed stay readable, and their rubric requires unknown findings when the necessary evidence is absent. Evaluations can supersede earlier assessments without deleting them, and evaluator usage remains separate from the work being compared. Recording an assessment does not launch an evaluator or start enrollment.

A lead thread can list trials, read their results, create drafts and, when you ask, start or stop them through `t3_experiments_*` tools. Helpers cannot change a trial. An experiment does not automatically promote a winning configuration.
