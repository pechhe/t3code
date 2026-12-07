import { msg } from "gt-react";

import type { SettingsSearchItem } from "./settingsSearch";

export const DELEGATION_SETTINGS_SEARCH_ITEMS = [
  {
    id: "delegation",
    title: msg("Delegation"),
    to: "/settings/delegation",
    searchTerms: ["agent models notes roles jobs subagents reviewer advisor effort order policy"],
  },
  {
    id: "delegation-child-permissions",
    title: msg("Helper permissions"),
    to: "/settings/delegation",
    scope: "environment",
    environmentOnly: true,
    searchTerms: ["delegated child runtime mode subagent permissions"],
  },
  {
    id: "delegation-trusted-claude-writers",
    title: msg("Let Claude helpers write with full access"),
    to: "/settings/delegation",
    scope: "environment",
    environmentOnly: true,
    searchTerms: ["trusted claude writers delegated subagent host access"],
  },
  {
    id: "delegation-advisor-idle-close",
    title: msg("Close idle advisors"),
    to: "/settings/delegation",
    scope: "environment",
    environmentOnly: true,
    searchTerms: ["advisor timeout idle close subagent"],
  },
  {
    id: "delegation-model-shadow",
    title: msg("Record the Decisions provider's model pick"),
    to: "/settings/delegation",
    scope: "environment",
    environmentOnly: true,
    searchTerms: ["shadow decision model pick delegation jev measurement"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const AWAY_SCHEDULE_SETTINGS_SEARCH_ITEMS = [
  {
    id: "scheduled-away",
    title: msg("Scheduled Away"),
    to: "/settings/threads",
    searchTerms: [msg("away schedule nightly overnight automatic unattended turn on")],
  },
  {
    id: "scheduled-away-start",
    title: msg("Away start time"),
    to: "/settings/threads",
    searchTerms: [msg("away schedule start night begin time")],
  },
  {
    id: "scheduled-away-auto-off",
    title: msg("Away morning auto-off"),
    to: "/settings/threads",
    searchTerms: [msg("away schedule cutoff morning turn off first message wake")],
  },
  {
    id: "scheduled-away-timezone",
    title: msg("Away timezone"),
    to: "/settings/threads",
    searchTerms: [msg("away schedule iana time zone local")],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const APPEARANCE_FEEL_SETTINGS_SEARCH_ITEMS = [
  {
    id: "vanilla-ui",
    title: msg("Vanilla T3 Code UI"),
    to: "/settings/appearance",
    searchTerms: [
      "vanilla stock upstream default ui t3 code t3 peach custom ui classic original plain theme composer sidebar",
    ],
  },
  {
    id: "interface-sounds",
    title: msg("Interface sounds"),
    to: "/settings/appearance",
    searchTerms: [msg("click tick audio sound effects hover composer sidebar mute")],
  },
  {
    id: "send-sound",
    title: msg("Send sound"),
    to: "/settings/appearance",
    searchTerms: ["sound audio send message air release pneumatic tube bell click dial"],
  },
  {
    id: "queue-sound",
    title: msg("Queue sound"),
    to: "/settings/appearance",
    searchTerms: ["sound audio queue queued message latch drop slot click dial"],
  },
  {
    id: "settle-sound",
    title: msg("Settle sound"),
    to: "/settings/appearance",
    searchTerms: [
      "sound audio settle settled done thread seat tick press pair soft detent whoosh metal stamp filed switch tap",
    ],
  },
  {
    id: "done-sound",
    title: msg("Done sound"),
    to: "/settings/appearance",
    searchTerms: [
      "sound audio notification alert thread done finished complete chime confirm kalimba classic",
    ],
  },
  {
    id: "needs-you-sound",
    title: msg("Needs-you sound"),
    to: "/settings/appearance",
    searchTerms: [
      "sound audio notification alert thread needs input approval failed stalled knock nudge pop classic",
    ],
  },
  {
    id: "send-motion",
    title: msg("Send motion"),
    to: "/settings/appearance",
    searchTerms: ["animation send message slide lift vacuum fly transition motion"],
  },
  {
    id: "composer-finish",
    title: msg("Composer finish"),
    to: "/settings/appearance",
    searchTerms: ["composer metal chassis silver anodized black screen colour color skin peach"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const SNAP_SHOT_OVERLAY_SETTINGS_SEARCH_ITEMS = [
  {
    id: "snap-shot-overlay-shortcut",
    title: msg("Show or hide shortcut"),
    to: "/settings/snap-shot",
    targetId: "snap-shot-enabled",
    searchTerms: ["snapshot overlay conversation hide show"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const AGENT_BROWSER_BACKEND_SETTINGS_SEARCH_ITEMS = [
  {
    id: "agent-browser-backends",
    title: msg("Agent browser"),
    to: "/settings/browser",
    scope: "project-defaults",
    searchTerms: ["phi t3 integrated backend default preview tools project override"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const PI_VCC_HYBRID_SETTINGS_SEARCH_ITEMS = [
  {
    id: "pi-vcc-hybrid",
    title: msg("Hybrid VCC"),
    to: "/settings/providers",
    scope: "environment",
    environmentOnly: true,
    searchTerms: ["pi vcc-hybrid vccHybrid compaction model effort thinking recall rerank jev"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const VERSION_CONTROL_SETTINGS_SEARCH_ITEMS = [
  {
    id: "version-control-preference",
    title: msg("Version control"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: ["git slipjay jujutsu jj project repository convert banner"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
