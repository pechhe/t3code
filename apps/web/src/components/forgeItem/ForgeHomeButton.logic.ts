import type {
  ForgeHome,
  ForgeHomeInboxGroup,
  ForgeHomeLandingStage,
  ForgeHomeNeed,
  ForgeHomeOtherNeed,
  ForgeHomeState,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";

/** Older servers may still include retired Arc reviews in both the list and its paged total. */
export const buildButtonCount = (state: ForgeHomeState | null | undefined): number => {
  if (state?.status !== "ready" && state?.status !== "unavailable") return 0;
  const home = state.home;
  if (!home) return 0;
  return Math.max(
    0,
    home.count - home.needsYou.filter((need) => need.kind === "arc_review").length,
  );
};

/** The newer of a decision's own answer and the polled read, so a later poll is never hidden by an earlier decision. */
export const latestForgeHomeState = (
  decided: ForgeHomeState | null,
  polled: ForgeHomeState | null | undefined,
): ForgeHomeState | null => {
  if (decided === null) return polled ?? null;
  if (polled == null) return decided;
  return (polled.readAt ?? "") > (decided.readAt ?? "") ? polled : decided;
};

/** Weave's Forge Inbox groups, in its order. Forge files each entry in one (`need.group`) and words it. */
export const forgeInboxGroups = [
  { key: "accept", label: msg({ context: "Forge inbox group" })`Accept` },
  { key: "answer", label: msg({ context: "Forge inbox group" })`Answer` },
  { key: "review", label: msg({ context: "Forge inbox group" })`Review` },
] as const;
export type ForgeInboxGroup = ForgeHomeInboxGroup;

export const forgeInboxGroupOf = (need: ForgeHomeNeed): ForgeInboxGroup => need.group;

/**
 * A recently landed Spec's stage as Weave draws it (`buildStatusGlyphs`): a ring whose inner disc
 * fills as work moves on. Landed is three-quarters teal, Accepted a green ticked disc, Live that disc
 * inside an extra outer ring; the three waiting states are Landed in amber.
 */
export interface ForgeStageGlyph {
  readonly tone: "teal" | "amber" | "green";
  readonly ring: "solid" | "halo";
  /** The inner disc's share, from twelve o'clock clockwise. */
  readonly fill: number;
  readonly tick: boolean;
}

export const forgeStageGlyph = (stage: ForgeHomeLandingStage): ForgeStageGlyph => {
  switch (stage) {
    case "in_production":
      return { tone: "green", ring: "halo", fill: 1, tick: true };
    case "accepted":
      return { tone: "green", ring: "solid", fill: 1, tick: true };
    case "waiting_audit":
    case "waiting_images":
    case "waiting_deploy":
      return { tone: "amber", ring: "solid", fill: 0.75, tick: false };
    case "landed":
      return { tone: "teal", ring: "solid", fill: 0.75, tick: false };
  }
};

/** One entry per need: a Spec (or Decision) once per kind. */
export const buildInboxKey = (need: ForgeHomeNeed) => `${need.kind}:${need.spec.id}`;

/** Home's needs in Inbox order: every group in turn, each keeping Weave's order. */
export const buildInboxEntries = (home: ForgeHome | null): readonly ForgeHomeNeed[] =>
  home === null
    ? []
    : forgeInboxGroups.flatMap((group) =>
        home.needsYou.filter(
          (need) => need.kind !== "arc_review" && forgeInboxGroupOf(need) === group.key,
        ),
      );

export const decisionActionLabel = (
  need: ForgeHomeOtherNeed,
  resolve: MessageResolver = m,
): string | null => {
  if (need.kind === "arc_review") return null;
  return need.kind === "decision_challenge"
    ? resolve(msg("Open the challenged Decision"))
    : resolve(msg("Accept or supersede"));
};

/**
 * The selected entry: the one chosen, else the entry now at its place (after a decision the next
 * one, or the last when it was last), else the first.
 */
export const buildInboxSelection = (
  entries: readonly ForgeHomeNeed[],
  chosen: { key: string; index: number } | null,
): ForgeHomeNeed | null => {
  if (entries.length === 0) return null;
  if (chosen === null) return entries[0] ?? null;
  return (
    entries.find((need) => buildInboxKey(need) === chosen.key) ??
    entries[Math.min(chosen.index, entries.length - 1)] ??
    null
  );
};
