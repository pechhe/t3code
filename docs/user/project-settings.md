# Settings and project overrides

T3 Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

**Settings → Projects** holds a project's own settings, such as its name, icon, checkouts and
actions. It opens on the project you were working in; pick another in the sentence at the top.

When connected to Weave, a project's colour and icon sync with its repository in Weave.
Repositories match automatically from the Git remote. Weave lists only repositories a person has
registered in Weave under **Settings → Repositories**; a project whose repository is not registered there
does not sync. Set **Repository (Weave)** to a registered `owner/name` key to link a project by hand; clear it to restore automatic matching. Enable **Local only**
to keep a project's appearance independent. Changes sync when you edit them and every five
minutes; an offline connection retries when it is available again.

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, T3 Code generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; T3 Code names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `t3/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
- **Safety**: Active sessions and shared worktrees are never removed. **Keep worktrees with local changes** defaults to **Uncommitted changes** (protects tracked edits and untracked files; removes ignored files like `.env`/build output). Choose **Any local files** (also protects ignored files except `node_modules`) or **Edited tracked files** (protects tracked edits only).
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and settled rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Champions

Use **Champions** to give an agent an ongoing responsibility for a project, such
as keeping page loads fast or tests reliable. A champion observes and scores; it
never repairs anything itself. Each champion shows its goal score, the measurements
it tracks and an activity feed of findings and results.

Create a champion with a goal and project, then let AI set up its metrics; the
champion starts once they are in. It works in two rhythms. **Readings** follow its
schedule: the server reads every metric that has a command, and a model wakes only to
measure what no command can. A **goal review**, weekly on Mondays by default, reads
the goal, the readings and their trends, recent changes and the code, looks for what
is weak or could be better, scores how well the area meets the goal from 0 to 10 and
raises findings. The score shows first among the readings. **How it works** in the
Champions list explains what every champion does.

Every finding that needs work opens a **case** in your Inbox: a new problem, a
metric that left its target, a goal score below target (7 unless the definition sets
another), an alarm, or a champion that is stuck. The case's first turn carries
everything an agent needs to diagnose it, fix it, write a Spec or ask you. While you
are attended a case waits for you: choose a model and press **Investigate & fix
here**, or reply. While you are away, a case starts on its own, and switching to Away
starts every case that has not run yet. A metric can carry an **alarm** value beyond
its target: reaching it, or failing to read twice in a row, starts its case at once,
even while you are attended. A case agent asks you in its own thread when only you
can decide, and closes the finding when it is fixed. A reading back in target closes
its finding only if its case never ran; once an agent has worked it, the agent closes
it.

### Champion models

**Champion models** at the top of the Champions screen sets the models every
champion runs on. Choose one for **readings**, and one for **goal reviews**, which also
sets up metrics. Each can have a backup. The picker is the one in
the composer, and pooled models are included. Changing it updates future checks;
work already started keeps its model.

To give one champion its own main model, open its settings and choose **This
Champion only**. The default's backup still applies to it.

At a usage limit, a pooled model moves to another of its accounts first. If none
is free, the backup runs. When neither can run, the check is skipped instead of
failing: the page says why and when each model returns, and the next scheduled
check runs on time. **Check now** still works once a model is back.

Cases run on your lead role's model, else the goal-review model.

To set metrics yourself, choose **Add metrics myself**. Advanced settings control
the readings cadence and the champion's own instructions. Agents can read and change
Champion models too.

Metric changes apply at once, whoever makes them: you on the page, the champion's
own checks, or an agent you ask in any thread ("add a metric for cold start time to
the Performance champion"). Nothing waits for you to accept it. The activity feed
records each change, what it added, changed or stopped tracking, and links the
thread that made it; a metric added or changed in the last week is marked **New** or
**Updated**, and its details say when. Expand a metric to inspect its source and
history. Missing measurements are unknown, not zero. Changing what a metric measures
starts a separate series; earlier readings remain available. **Ask AI to review
metrics** runs the setup model to improve them. **Fix with a lead** starts a Spec
lead thread that works out what is wrong with the metrics and plans and builds a fix.

A metric can name a command that produces its value. The server then runs that
command itself at each check, in the project folder, and records what it printed;
no agent measures or reports that metric. A readings run whose metrics are all read this
way finishes without starting an agent at all, whatever the readings say. The server runs a new or changed command once when the metric is
saved, and refuses the change if it does not print a value, so a metric that cannot
be read is never added. A command that later fails, runs longer than 30 seconds or
prints something other than a number is recorded as a failed reading, never as zero. A value whose metric has no target
reads **No target**, and one read under a definition you have since changed reads
**Earlier definition**.

A champion's own threads stay out of the chat list unless the thread itself waits on
you; open one from the champion page. A decision asked before cases replaced decision
requests still waits on its card: **Approve proposed** answers in one click, and
**Answer differently** opens a box for your own answer; the answer goes to the
finding's case.

A champion can also attack a UI through many browser journeys at once, against a
disposable copy of the app that holds only made-up data. Besides clicking, a journey
can press Tab, Shift+Tab, Enter, Escape, Space and the arrow keys, so keyboard-only
paths get tested too; it types only values the champion supplies. The champion plans each
journey from the controls its start page actually shows. A journey that fails on its start
page looking for a control that page never showed is logged as a planning miss and is never
replayed, since the plan was wrong, not the app. Any other failing journey tells
nobody. It becomes a finding only when a stronger agent reproduces it alone on a
fresh copy, and it closes when that replay passes on a later build. A confirmed bug
opens a case like any other finding, and the replay still closes it. These checks
never repair anything themselves, wait while the machine is busy and say so when they ran
reduced or could not finish. Set one up through its project's agent, which supplies
the commands that start and stop the copy.

Agents you work with can do anything on the Champion page for you, such as pausing a
champion, changing its metrics, running **Check now** or starting **Fix with a lead**.
Answering a decision stays yours: an agent either leaves it waiting for you on the
page, or answers it with your own words, quoted from a message you typed in its
thread. That shows **Approved by you**, the thread it came through, when, and your
words.

What a champion learns builds up on its **Learnings** tab, beside the dashboard, and
also appears as dated activity notes. Each learning leads with one plain sentence;
expand it for the full conclusion, what was tried, its dated sources and earlier
versions, and who recorded it. Search finds words in the sentence, question or
conclusion; **Due for review** shows learnings past their review date. Other agent
threads can contribute learnings too: a contribution counts at once; on its next check
the champion confirms it or replaces it with a reason, and the original stays in its
history. Agents on a linked environment can search and read these learnings and
contribute their own, and with a full-access link they can read and act on the
champions themselves: list them across every linked machine, change their metrics,
or answer a decision using your approval typed in their own thread. Older conclusions stay available; a learning due for review is
uncertain, not deleted.

When the server can reach your agent-config checkout (`T3CODE_AGENT_POLICY_ROOT`), every champion also lives as a folder in it, `champions/<repository>/<id>/`: its definition and charter in `champion.md`, its metrics, its learnings, its open findings and its readings. The machine named as `runner` in `champion.md` is the only one that runs the champion, and it saves the champion's changes back to the folder. You and your agents can edit the definition, metrics and learnings in the folder directly; once the edit is pushed, the runner applies it within about a minute. To move a champion to another machine, change its `runner`. A new machine that finds a folder naming it takes the champion over, with its learnings and open findings.

A champion can instead live in the repository it watches, at `.agents/champions/<id>/`: its `champion.md`, metrics and learnings change there like any other file, landed through your normal process, and T3 picks up the landing within about a minute. Only its readings and open findings stay in agent-config. T3 never writes to your project repositories, so the champion page shows where such a champion is defined instead of offering to edit it, and an agent that learns something lands it there. Define each champion in one place only: one defined both in a repository and in agent-config runs on no machine until one copy is removed.

Pausing stops new scheduled readings and reviews, while existing work continues.
**Check now** while paused measures and reports only. Resuming starts from the
next due time rather than replaying every missed check. Retiring stops future
checks and preserves the history and any unfinished work.

On native mobile, open **Settings → Champions** to see current readings, manage
checks and respond to findings or decisions. Create champions and edit metric
definitions on web or desktop; those clients also show the complete activity
history.

## Agent browser access

Browser access changes apply when an agent session next starts. Backend choices can allow the
integrated browser, Phi, or both, with one enabled browser as the default. Existing installations
keep the integrated default. An open tab keeps its original browser and profile when defaults
change.

Phi opens pages outside T3 Code's browser panel. Private checks use isolated incognito windows;
work needing your sign-in uses the shared Agents Space and waits when you take control. Hand
control back before asking the agent to resume. When you ask, an agent can also work in your own
window: it carries on in the tab you have selected, or opens a new tab beside it. It never closes
a tab it did not open there, and it needs Phi's Settings > Developer > "Allow agents to operate
your Spaces". If Phi is unavailable, the agent reports that failure rather than opening the page
in another browser.

Delegated browser agents use Phi through T3 Code's browser tools only, when their task selects it.
They have no shell, cannot change files, and cannot touch another task's tabs. Implementers check
their work with bounded browser tasks on the integrated browser, never Phi.
They are refused up front,
with the reason, when browser access is off for the project, Phi is not enabled, the Phi skill is
missing, or Phi cannot be reached. Turning access off mid-task stops their browser actions, but
they can still close their own tabs.

Phi's key helper supports ordinary keys and Shift selection, but native Meta shortcuts are
unavailable. Agents replace text by typing with `clear=true` instead. Custom click and
typing deadlines are also unavailable; navigation accepts a deadline.
Servers with the skill installed elsewhere can set `phiBrowserSkillDirectory` in server settings;
the default is `~/.agents/skills/phi-browser`. New sessions use the changed directory.

### Bounded browser tasks

Agents drive pages with one set of browser tools. By default a tab is a fresh headless tab of
the integrated browser that only the agent's session can use; Phi, your thread's browser panel and
saved browser profiles are opened only when the agent asks for them, and a delegated browser
agent keeps the browser its task chose. An agent drives a tab in short batches of steps; on a
headless tab, and for delegated browser agents, those steps never run page code, upload files or
answer dialogs, and implementers and reviewers take at most 10 steps at a time.

An agent can hand a defined job on a page to `browser_task` instead of driving each step: reach
a page, fill a form with values it supplies, or capture one element. It runs on a headless tab
the agent opened with `browser_open`, never on Phi. The agent names
the fields, the only clicks, key presses or URLs allowed, an explicit submit target and the checks
that define success; text checks ignore letter case, since pages often restyle text in capitals; the supplied fields are filled directly, Jev only picks among the other steps, and the result is `passed` only when every check holds
on the final page. A run defaults to 12 actions, 16 decisions and 60 seconds, up to 24, 32 and 120
seconds. It holds the tab exclusively while it runs. Afterwards the agent keeps working in the same
tab, reading the page first if an action's outcome is `uncertain`, since a cancelled or unanswered
action may still have taken effect. A server restart ends the tab, so retrying the task is refused
rather than run again; the agent reads the page in a new tab first. It never types a password
itself or writes text of its own; see **Saved logins** below.

When the agent already knows the path, it can give the task an ordered list of steps instead: each
runs once, in order, with no model call, and screenshots taken between steps come back as evidence
tied to the step and page that produced them. Jev steps in only when a step's target is covered,
for example by a cookie banner, or has not appeared yet, or when the step names a repeated control
with a hint, as below. A target the page plainly lacks, such as a
stale link name, stops the task straight away and names the nearest matches. A task stopped by a
target that matched several elements, the wrong kind of control or nothing at all lists the
elements it found, each with a target that picks it, so the agent can send it again; one stopped
because the page changed under it says to read the page again first. Every stopped task also names
its fault: the request was wrong, the page changed, the page likely has a defect, or a limit or
infrastructure problem. When a control's
name carries text that changes, such as a support case row that includes the case's age, the agent
can name it by a part of its name that appears once on the page instead; the task still acts only when exactly one control
matches, and reports the full name it used. A control the page leaves unnamed can be named by its
role alone when it is the only one of its kind, such as a page's single dropdown, and a clickable
element with no role by its visible text, such as a pop-up's "Close". When several controls share a
name, such as a "past" link in both a page's header and its list, the agent adds a hint like "in
the header": Jev picks one, and the result names the one it chose. A name longer than 900 characters cannot be matched. Screenshots are saved
as browser artifacts, at most eight per task; Claude and Codex agents can ask to see the last three
inline.

For exploring, such as testing a page for paths no one scripted, the agent can turn on page reach
for a goal: Jev may then click any control it can see, tick a box or pick a dropdown option, not only
the ones the agent named, and the result lists each control it used as the page described it. Jev
still never types text of its own, and the checks still decide success. Because it may press Save,
Send or Delete, the agent sets two fences on real data: the sites the task must stay on (by default
the tab's own), where any page change to another site, a redirect included, is stopped before it is
sent and a pop-up is refused, and the controls to avoid, which are never offered or clicked. The
avoid list goes by what the page calls a control, so one the page renames can slip through.

Ordinary threads, scheduled runs and every editing agent, delegated workers included, can run
bounded tasks with `browser_task`, as can a browser agent on the integrated browser
and a reviewer whose role policy grants `browserTasks`. Each opens fresh tabs on the integrated browser with no cookies from elsewhere,
and only the session that opened a tab can use it. They follow **Agent browser access** with the integrated
browser enabled, checked on every call: turning it off stops further work at once, while closing a
tab or cancelling a task still works. A reviewer using them stays read-only. A tab no task or
snapshot has used for five minutes is closed.

To see how bounded tasks are going on a machine, run `t3 browser report` there. It reads the
environment's own record of every `browser_task` call, including calls refused before they ran,
and prints the passed, blocked, failed, refused and cancelled counts and rates by agent harness,
by mode (ordered steps, goal or page reach) and by fault, for the last 24 hours; `--hours` changes
the window and `--json` prints the same summary as JSON. The record keeps 90 days and holds no page
content, typed values, logins or addresses.

#### Browser scripts

Work that needs a script, such as page code, loops over many pages or timings taken in the page,
runs with `t3 browser run <file>`. The file is a JavaScript or TypeScript module whose default
export receives T3's browser tools and returns a result; `t3 browser run --help` gives the details.
From an agent's thread it acts as that agent and needs the same browser access as bounded tasks;
from your own shell it acts as you, for the project that holds the current directory. A run from
your own shell, or from any process outside a thread such as a Champion's collect command, gets
the same browser tools as an agent's run. Each run starts with fresh storage that all its tabs
share, has a time limit (300 seconds by default, at most 1,800) and an output limit, and closes
its tabs when it ends, however it ends. A run that has run page code cannot type a saved login,
and one that typed a login runs no page code.
`t3 browser report` also counts runs by agent harness and outcome.

On Cursor, and on OpenCode wherever its threads share one server (newer OpenCode versions, or a
server you run yourself), T3 cannot tell an agent's commands from your own, so `t3 browser run` there acts as you, like any other command the agent
runs on the machine. Give those agents browser scripts only where you would give them your shell.

#### Saved logins

A bounded task can log in to a site without the agent ever seeing the password. The server reads
the password from Bitwarden Secrets Manager, through the `bws` command on the machine running T3
Code, and types it into the page's password field itself. The password never appears in the
agent's results, Jev's input, screenshots or logs, and a screenshot that might show it, such as one
taken after **Show password**, is refused.

To add a login, save it in Bitwarden Secrets Manager with a key starting `BROWSER_LOGIN_`, for
example `BROWSER_LOGIN_EXAMPLE`, and list the sites it may be used on in the secret's note, one
origin per line, such as `https://example.com`. The login works only on those exact origins, never
on a subdomain or another port, and only in a password field. Only keys with that prefix can be
used, so no other secret ever reaches a page. When an agent opens a tab, it is told which logins
are saved for that site; it then names the key in its task.

Anything a bounded task can be given, including reviewers and scheduled runs, can use every saved
login, so save only logins you are happy for agents to use. A server without `bws` set up refuses
saved logins with a message and works as before otherwise. If a login task is blocked, the field is
emptied and the agent runs the login again as a new task.

## SlipJay policy

In a SlipJay project, select the project and open Project to see **SlipJay policy**: the settings
committed to the project's integration branch, which every machine and agent uses.

- Change the spare workspace count, the process level (**Standard** or **Light**) or the landing
  checks, and the change saves itself: a count or level when you choose it, the landing checks
  when you leave the box. Each save lands one change through the runner without running the
  landing checks; the section shows its place in the queue, then its landing, then the outcome.
  Landing checks that cannot be read stay unsaved, with **Discard** to return to the policy in force.
- If someone changed the policy since you opened it, the save is refused as stale and the section
  shows the policy now in force. A check whose command does not exist on the runner is refused too,
  with SlipJay's reason, and nothing changes.
- **This machine's spares** lowers the spare count on the machine running your T3 Code server only.
  Choose **At most 0** to keep no spares there.
- The release branch, tracker, shared paths and generated paths are shown but are changed in
  `slipjay.json`.

Saving needs SlipJay 3.27.0 or later on the machine running your T3 Code server.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

On web and desktop, open **Scheduled** from the sidebar's bottom row, next to Usage.
Your tasks are listed on the left; select one to edit it in place, or choose
**New task**, which opens the same view empty.

A task reads as a sentence: when it runs, which machines and projects it runs on,
where each run works, where its runs post, and which subagent role runs it. Pick
several machines or projects to run the same task in each: every machine runs its
own copy, in each chosen project it has. A project a machine lacks is skipped, and
the editor says so.

- **A fresh workspace** gives each run its own checkout: a SlipJay workspace in a
  project with `slipjay.json`, a Git worktree elsewhere. **The project checkout**
  runs in the project folder itself, in a SlipJay project too.
- **The role** (such as implementer) picks the model and effort from your
  delegation policy on each machine at every run, so a policy change reaches the
  task without editing it. The editor shows the model the role prefers. Your policy
  has six roles — implementer, lead, scout, browser, reviewer and advisor — which differ by what they may do, not by which models may take their
  work: any model a role lists can take its UI work, and a note on a model says
  what it is good at. Agents ask for one writing role: an implementer handed a whole
  Spec runs as that Spec's lead, so give the lead the implementer's model list and
  Settings shows them as one job. A task saved under an old role name still runs as the
  implementer.

Every task here is a long-running routine. A one-off look-again an agent used to
file as a check-back is now a wait its thread parks on: the thread finishes, and
T3 wakes it at that time. At start, T3 turns each enabled one-off check-back that
continues its own thread under the default role into such a wait. Repeating,
webhook, new-thread, fresh-session, overridden and disabled check-backs stay here,
unchanged.

The Scheduled icon shows a dot while a task runs and a count of failed runs you
have not opened yet; its tooltip gives the next run time.

A run's prompt appears in its thread as a **Scheduled task** message rather than
as yours, and the agent is told it is a routine trigger, not a new instruction or
an answer from you.

On mobile, create and manage scheduled tasks in **Settings → Scheduled tasks**.

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. A task that posts into a thread runs in that thread's workspace and follows its model. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **When a webhook arrives** as a task's trigger to start runs from external services (e.g., GitHub PR or CI events). Each machine a webhook task runs on has its own URL. A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
