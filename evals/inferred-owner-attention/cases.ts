export interface InferredOwnerAttentionCase {
  readonly id: string;
  readonly source: string;
  readonly expectedNeedsYou: boolean;
  readonly threadTitle: string;
  readonly parkedWaitTitles: ReadonlyArray<string>;
  readonly finalAssistantReply: string;
}

export const cases: ReadonlyArray<InferredOwnerAttentionCase> = [
  {
    id: "explicit-waiting-on-you",
    source: "inferred-owner-attention: idle thread ending with explicit waiting-on-you status",
    expectedNeedsYou: true,
    threadTitle: "Migrate billing webhooks",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "I updated the webhook verification handler in acme/app and ran the unit suite (42/42 passing).",
      "",
      "🔴 Status: Waiting on you — staging uses a separate signing secret that is not in the project vault.",
      "",
      "**For you:** Add the staging webhook secret or confirm if I should skip staging verification and deploy directly to canary.",
    ].join("\n"),
  },
  {
    id: "parked-wait-plus-triage",
    source:
      "inferred-owner-attention: parked time waits while final reply asks owner to triage an issue",
    expectedNeedsYou: true,
    threadTitle: "Route optimisation worker investigation",
    parkedWaitTitles: [
      "Check overnight queue metrics at 08:00",
      "Follow up on worker memory usage",
    ],
    finalAssistantReply: [
      "The telemetry job is scheduled for tomorrow morning and the two existing watches remain active.",
      "",
      "While reviewing the logs in acme/app I found a separate race in ACME-412 where retries double-charge priority jobs.",
      "",
      "**For you:** Do you want ACME-412 triaged into this sprint as a P1 fix, or deferred behind the queue migration?",
    ].join("\n"),
  },
  {
    id: "parked-wait-plus-go-ahead",
    source:
      "inferred-owner-attention: parked wait with explicit invitation to give go-ahead on next step",
    expectedNeedsYou: true,
    threadTitle: "Daily engineering briefing — acme/app",
    parkedWaitTitles: ["Next scheduled digest"],
    finalAssistantReply: [
      "All scheduled builds are green and yesterday's release had zero error spikes.",
      "",
      "ACME-508 (stale cache invalidation on project rename) is scoped, low-risk, and ready to implement.",
      "",
      "Say the word whenever you want me to lead and build ACME-508.",
    ].join("\n"),
  },
  {
    id: "option-choice-without-status",
    source: "inferred-owner-attention: direct architecture choice with no status block",
    expectedNeedsYou: true,
    threadTitle: "Add PDF export to invoices",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "I prototyped both export paths in /home/user/acme/app:",
      "1. Server-side Chromium rendering — exact CSS match, adds ~180 MB to the worker image.",
      "2. Pure TypeScript PDF builder — zero browser runtime, requires maintaining a separate layout template.",
      "",
      "Which option do you prefer before I wire up the endpoint?",
    ].join("\n"),
  },
  {
    id: "plan-approval-gate",
    source: "inferred-owner-attention: concrete proposal asking owner to confirm before proceeding",
    expectedNeedsYou: true,
    threadTitle: "Backfill invoice currency column",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "Dry run against the replica finished in 14 seconds and touched 84,210 rows with zero constraint violations.",
      "",
      "Want me to go ahead and run the production backfill during the next low-traffic window?",
    ].join("\n"),
  },
  {
    id: "owner-action-unblock",
    source: "inferred-owner-attention: blocked on external action only the owner can take",
    expectedNeedsYou: true,
    threadTitle: "Publish acme/cli release",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "The release branch is tagged and all CI checks are green, but the package registry rejected the publish token as expired.",
      "",
      "Can you rotate the npm publish token in the release environment and let me know once it is updated so I can re-run the release?",
    ].join("\n"),
  },
  {
    id: "finished-clean-landing",
    source: "inferred-owner-attention control: completed task with nothing needed from owner",
    expectedNeedsYou: false,
    threadTitle: "Fix sidebar scroll jitter",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "Removed the redundant layout measurement on scroll in acme/app and added a regression test.",
      "",
      "Verified with lint, typecheck, and 28 focused tests passing. Landed on main as commit 9f4c12a.",
      "",
      "🟢 Status: Done — landed on main; no further action needed.",
    ].join("\n"),
  },
  {
    id: "optional-housekeeping-quit-app",
    source: "inferred-owner-attention control: passive housekeeping reminder requiring no reply",
    expectedNeedsYou: false,
    threadTitle: "Install desktop nightly build",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "Landed the fix on main and staged the updated desktop bundle.",
      "",
      "🟢 Status: Done — build verified and staged.",
      "",
      "**For you:** Quit the desktop app whenever convenient to apply the staged update. No reply needed.",
    ].join("\n"),
  },
  {
    id: "passive-build-wait",
    source: "inferred-owner-attention control: thread waiting on CI/deploy with no owner question",
    expectedNeedsYou: false,
    threadTitle: "Roll out worker pool tuning",
    parkedWaitTitles: ["Wait for CI and staging deploy"],
    finalAssistantReply: [
      "Pushed the pool sizing change and queued the branch for landing.",
      "",
      "Waiting on the CI pipeline and staging rollout to finish; I will report back once production health checks are green.",
    ].join("\n"),
  },
  {
    id: "passive-timer-wait",
    source:
      "inferred-owner-attention control: scheduled timer watch with nothing required from owner",
    expectedNeedsYou: false,
    threadTitle: "Monitor overnight cache warm-up",
    parkedWaitTitles: ["Check cache hit rate at 09:00"],
    finalAssistantReply: [
      "Cache pre-warming started cleanly across all four shards. Watching until 09:00 to verify hit rates; nothing needed from you.",
    ].join("\n"),
  },
  {
    id: "informational-answer-no-ask",
    source: "inferred-owner-attention control: direct answer to a question with no follow-up ask",
    expectedNeedsYou: false,
    threadTitle: "How does API rate limiting work?",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "In acme/app, per-tenant API limits are enforced in the edge gateway using a 60-second sliding window (1,200 requests/min default, 6,000 for enterprise plans).",
      "",
      "Burst overrides live in config/rate-limits.json and reload automatically without restarting workers. Everything is already configured as expected.",
    ].join("\n"),
  },
  {
    id: "deploy-summary-complete",
    source: "inferred-owner-attention control: finished release status report",
    expectedNeedsYou: false,
    threadTitle: "Deploy v2.4.1 to production",
    parkedWaitTitles: [],
    finalAssistantReply: [
      "Deployed v2.4.1 of acme/app to both eu-west and us-east.",
      "",
      "Health checks, error rates, and p95 latency are normal after 15 minutes of traffic.",
    ].join("\n"),
  },
];
