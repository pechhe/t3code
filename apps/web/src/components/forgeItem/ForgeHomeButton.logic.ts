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

/** The amber count on the Forge button: Needs you. Nothing, rather than 0, when none. */
export const buildButtonCount = (state: ForgeHomeState | null | undefined): number =>
  state?.status === "ready" || state?.status === "unavailable" ? (state.home?.count ?? 0) : 0;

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
  { key: "accept", label: msg("Accept", { $context: "Forge inbox group" }) },
  { key: "answer", label: msg("Answer", { $context: "Forge inbox group" }) },
  { key: "review", label: msg("Review", { $context: "Forge inbox group" }) },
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
        home.needsYou.filter((need) => forgeInboxGroupOf(need) === group.key),
      );

/**
 * The selected entry: the one chosen, else the entry now at its place (after a decision the next
 * one, or the last when it was last), else the first.
 */
export interface ForgeArcReviewSummary {
  readonly outcome: "won" | "folded" | null;
  readonly outcomeLabel: string | null;
  readonly verdict: string | null;
  readonly revision: number | null;
}

export const buildArcReviewSummary = (
  need: ForgeHomeOtherNeed,
  resolve: MessageResolver = m,
): ForgeArcReviewSummary | null => {
  if (need.kind !== "arc_review" || need.review?.state !== "review_ready") return null;
  return {
    outcome: need.review.outcome,
    outcomeLabel:
      need.review.outcome === "won"
        ? resolve(msg("Won", { $context: "Arc review outcome" }))
        : need.review.outcome === "folded"
          ? resolve(msg("Folded", { $context: "Arc review outcome" }))
          : null,
    verdict: need.review.verdict,
    revision: need.review.revision,
  };
};

export const buildOtherNeedActions = (
  need: ForgeHomeOtherNeed,
  resolve: MessageResolver = m,
): ReadonlyArray<{ readonly label: string; readonly act: string | null }> => {
  if (need.kind === "arc_review") {
    if (need.review?.state === "review_ready") {
      return [{ label: resolve(msg("Decide in Weave")), act: null }];
    }
    if (need.review?.state === "no_reviewer") {
      return [{ label: resolve(msg("Open Arc in Weave")), act: null }];
    }
    return need.readyToClose
      ? [{ label: resolve(msg("Close", { $context: "verb, closes an Arc" })), act: "close" }]
      : [
          {
            label: resolve(msg("Continue", { $context: "verb, keeps an Arc open" })),
            act: "continue",
          },
          { label: resolve(msg("Close", { $context: "verb, closes an Arc" })), act: "close" },
        ];
  }
  return need.kind === "decision_challenge"
    ? [{ label: resolve(msg("Open the challenged Decision")), act: null }]
    : [{ label: resolve(msg("Accept or supersede")), act: null }];
};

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
