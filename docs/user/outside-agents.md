# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your T3 Code environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use T3 Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) require **T3 Connect** enabled on the environment.
- To also reach other machines through the same connection, enable **Settings → Labs → Linked environments** and [link them](./remote-access.md#link-another-environment).
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the T3 Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running T3 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** T3 Code.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread show "$id"
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.

## Delegate from a terminal agent

`t3 agent` lets a standalone Claude Code or Codex session submit a bounded task
without starting a second lead agent. The environment's maintainer must have set
up a model policy; see [managed agent delegation](../operations/agent-delegation.md).
Sign in with its MCP URL:

```sh
t3 agent login --endpoint https://<environment-address>/mcp
t3 agent attach --endpoint https://<environment-address>/mcp --request-file session.json
t3 agent roles --endpoint https://<environment-address>/mcp --request-file roles.json
t3 agent submit --endpoint https://<environment-address>/mcp --request-file task.json
```

Open the login URL printed in the terminal and approve that sign-in. Credentials
stay in a private local store; they are never part of the task file. Use
`--request-file -` for JSON on stdin. Each command's `--help` lists its options.

The session file identifies the project, external session and exact workspace
on the destination computer. Use the assigned SlipJay workspace when the project
uses SlipJay. T3 rejects paths on the wrong host or from another repository.
The returned session key goes in subsequent role and task requests. A task carries
a canonical role, task class, work ID, attempt ID and transport request ID;
review tasks also pin the source revision. Role discovery explains unavailable
models and unsupported execution boundaries before you submit. Every kind of review
draws on the Reviewer's one model list. Every writer runs
with shell networking and host filesystem access beyond the assigned checkout,
so it can install packages, read credentials and commit to the repository store
it shares; the task's authorised scope remains its assigned work. Claude writers
additionally require the destination owner's trusted-writer opt-in
(**Settings → Delegation → Let Claude helpers write with full access**) and an
effective Full access child. Use `"executionRequirement": "sandbox-required"`
when host access is unacceptable.
Browser and visual-check roles remain unavailable through this route. See
[trusted Claude writers](../operations/agent-delegation.md#trusted-claude-writers)
for enablement and migration semantics.

The session's workspace is the lead's own. Helpers share it by default: leave
`workspaceAssignment` unset and allocate no separate workspace. Settle shared
parts first, split by responsibility, and have the lead commit the result.

Allocate a separate workspace and submit with `"workspaceAssignment": "isolated"`
only for an attempt you may discard, competing attempts, work needing its own
server or database, or a worker fixing something outside the current work.
An isolated submission refuses the lead's own checkout, the project's main
checkout, a subdirectory, another repository and a workspace another task is
already writing in. The helper stays owned by the same session. When it finishes,
`status` returns a `handoff` with the exact revision to adopt and whether the
workspace was clean. Adopting it into the lead's candidate is the lead's job and
is not a landing. Helpers in another repository also need isolation, but require
an in-app thread rather than this external-session route.

A review task pins the candidate as `sourceRevision` and declares `review`:
`"scope": "change"` for a candidate landing, with its `baseRevision` and the
`includedChanges` attributed to it, or `"scope": "spec"` for a Spec's integrated
outcome, with `specRef` and the `specRevision` of the body read. `coverage` says
whether the review covers the whole landing or Spec (`complete`) or only part
(`partial`). A follow-up review of material changes since an earlier one sets
`priorReview` to that review's work ID and source revision, with the same source
as its `baseRevision`. To record an earlier review's change again against another
base or source, such as its published commit after landing, also set
`priorReview.baseRevision` to the base that review used: T3 refuses unless both
diffs read in the pinned workspace are the same text apart from blob ids and hunk positions. Use `reviewer` for either scope; it runs read-only with fresh context. Codex and Claude enforce that
read-only access natively; another provider's reviewer runs under its account's
own permissions.

Keep the same work and attempt IDs when retrying a submission, including after a
disconnect or server restart. Use a new attempt ID for new execution of that work,
after the previous writer has stopped. The response includes a task ID, selections
and any experiment assignment IDs. `status`, `wait`, `cancel` and `evidence` take
that task ID. Waiting is bounded and does not cancel work when its timeout expires;
disconnecting the terminal also leaves accepted work running. `outcome` records
the owning caller's claim against a returned assignment ID as self-report.

To continue a task of any role in its existing conversation, submit
`followup` containing one of its task IDs as `taskId`, the workspace's current
`sourceRevision` and the `changes` since its previous task. Keep
`externalSessionKey`, supply a new stable `clientRequestId`, and put the question or
correction in `task`; omit `agentTask` and target or runtime overrides. Use it for
repeated advice on one piece of work, to send a worker its corrections instead
of starting a fresh one, and to finish a reviewer or browser task that stopped partway. The same conversation, model, workspace and permissions
are reused, with a separate task ID and result for each follow-up. Tasks originally started
with a source revision are checked against the
follow-up's revision. Workers started without a pin stay unpinned as they write.
Finish one task before starting the next. Cancel any of its task
IDs when the work ends; this closes the whole conversation and prevents further
reuse. A verified-completion or cancellation outcome for experimental work also
prevents further follow-ups; reported failures can still be corrected.
A new review round started fresh, with the prior findings in the brief, is the caller's choice when it wants an independent judgement.
Conversation reuse reduces repeated briefing, but prompt caching and its savings
depend on the provider and timing.

Revoking the sign-in in Connections, or allowing it to expire, stops its owned
work and denies further access. `t3 agent logout` removes the local credential;
it does not revoke the server grant. After expiry, log out and sign in again.
A new sign-in has a new owner and cannot adopt the old sign-in's tasks.

## Enroll work before choosing how to execute it

Trials that assigned a delivery approach (`inline-first` or `delegate-earlier`) are
retired: a thread's [delegation stance](composer.md#delegation-stance) now decides how
much it hands off. T3 refuses to create or start one, and refuses enrollment while an
old one is still running. Earlier trials and their results stay readable. Enrolling
work still records how it was executed, with no assigned approach.

Use `t3 agent work-enroll --endpoint <server> --request-file <json>` before choosing
inline or delegated execution. Supply `workId`, `description`, `taskCategory`,
the attached `externalSessionKey`, and `reportedOrchestratorSelection` (including
its effort option). Set `alreadyStarted` for work that has begun: it is excluded
from prospective assignment. `sourceRevision` can pin the source for child work.
The returned unit includes its immutable policy snapshot; `assignedPolicies` is
empty now that no approach trial can run. Repeating the same request returns that original
assignment across reconnects or retries; changing its work description or source
under the same identity is refused.

Record the choice with `work-allocate`: `id`, `workUnitId`, `allocation` (`inline`
or `delegated`), a practical `reason`, and nullable `deviationReason`. A changed
allocation or exception to the assigned policy needs a reason. For delegated work,
include the unit ID as `agentTask.workUnitId` in `submit`. T3 pins that policy and
checks the workspace and source before the task starts. Inline implementation needs no implementation task or artificial child. Optional
advisor and independent reviewer tasks can link to the same unit without changing
its implementation allocation; their usage remains part of the total. Advice can
inform allocation after enrollment, and review follows an allocation decision.

`work-evidence` records parent attribution and intervals for briefing, startup,
wait, execution, inspection, rework, verification or advice. External parent usage
must have a stable `externalSegmentId`; it remains a self-report. In a T3 parent,
whole-turn attribution names its own `threadId` and `providerTurnId`: the server
uses provider counters and refuses reuse of that turn for another unit. If a turn
interleaves Tickets, enroll a coherent wave/session or mark the attribution partial
rather than charging the full turn to each Ticket. Child telemetry comes from the
linked tasks automatically, including their attempts and continuations.

`work-outcome` records an outcome against an enrollment's assignment ID without a
task ID. CLI and MCP model claims remain `self-report`; they cannot establish
independent acceptance. Evidence-linked human or independent acceptance uses the
existing trusted experiment outcome service. Failures, cancellations, rework,
constraint misses and later validated defects remain attached to the assigned unit.

`work-read` returns parent/child coverage, observed usage and total-usage missingness,
requested/assigned/effective child bindings, actual allocation and deviations.
Parallel activity is unioned rather than summed as elapsed completion; observed
overlap does not prove useful work. Missing parent counters are not zero. Partial
coverage leaves complete total token counts null, while retaining observed subtotals.
Experiment reports preserve the full intention-to-treat denominator and exclusions
when detailed work is paginated. These are descriptive samples, not significance,
subscription charges or an automatically promoted winner.

## Read a workspace

An agent attached to a workspace (`t3 agent attach`, or `agent_session_attach` over
MCP) can inspect that exact checkout without starting a helper, opening a shell or
getting write access. It needs a **Read only** sign-in or better and the session key
from the attach. Nothing is copied: each tool reads the checkout as it is now.

1. `workspace_read_context` returns the VCS type (Git or Jujutsu), the current
   revision and parents, uncommitted changes, and a **token**.
2. `workspace_search`, `workspace_read_file`, `workspace_vcs_status`,
   `workspace_vcs_log` and `workspace_vcs_diff` take the session key and that token.
3. `workspace_test_evidence` shows the SlipJay landing result already recorded for
   the workspace. It runs nothing.

If the workspace changes after the token was issued, every call fails with
`stale_source`; call `workspace_read_context` again. Paths are relative to the
workspace root. Ignored files, binary or oversized files, credential and key
files, runtime stores such as `.t3`, `.git` and `.jj`, and files containing secret
material are refused, and diffs leave them out. Results are capped (about 20 KiB
per call) and continue with a `nextCursor`.

A Jujutsu working copy is read without snapshotting it, so `snapshotAt` shows when
jj last recorded it. Edits made since are found by comparing the disk with that
snapshot and are marked `disk` in the change list. This is bounded: only files
modified at or after the snapshot are compared, at most 25 by content (the rest
are listed as modified), and a very large tree or an unreadable ignore list sets
`observationComplete` to false. A file rewritten with its old modification time
(`cp -p`, `rsync -a`) is not noticed in jj. Git working copies are exact.

Linked environments cannot use these tools. `workspace_test_evidence` reports
the SlipJay landing recorded for the workspace, with its checks and the commit it
published. `sourceMatch` is `current` only when that landing published exactly
this clean revision, `stale` for a finished landing of other source, `unverified`
for one still running, and `none` when nothing was recorded. Its checks fit the
same response budget as the other tools (at most 30, with long commands, outcomes
and failing test names shortened), and `truncated` is true when any of them was
left out or shortened. A command you ran inside T3 is not part of this record.
