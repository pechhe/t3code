import { CHAMPION_STATUS_LABELS, type ChampionStatus } from "@t3tools/client-runtime/champions";
import type { ChampionFinding } from "@t3tools/contracts";

import type { ChampionGoalHealthStatus } from "./champions.logic";

type BadgeVariant = "warning" | "info" | "success" | "outline";

const STATUS_VARIANTS: Record<ChampionStatus, BadgeVariant> = {
  attention: "warning",
  "setting-up": "info",
  checking: "info",
  working: "info",
  "off-target": "warning",
  unknown: "outline",
  stale: "warning",
  unmeasured: "outline",
  untargeted: "outline",
  healthy: "success",
  paused: "outline",
  retired: "outline",
};

export const statusBadge = (status: ChampionStatus) => ({
  label: CHAMPION_STATUS_LABELS[status],
  variant: STATUS_VARIANTS[status],
});

export const FINDING_VARIANTS: Record<ChampionFinding["status"], BadgeVariant> = {
  open: "warning",
  verified: "success",
  dismissed: "outline",
};

export const GOAL_HEALTH_VARIANTS: Record<ChampionGoalHealthStatus, BadgeVariant | "error"> = {
  material: "error",
  insufficient: "warning",
  deteriorating: "warning",
  healthy: "success",
};

/** The list's dot beside the health label; a retired champion has no health. */
export const GOAL_HEALTH_DOTS: Record<ChampionGoalHealthStatus | "retired", string> = {
  material: "bg-destructive",
  insufficient: "bg-warning",
  deteriorating: "bg-warning",
  healthy: "bg-success",
  retired: "bg-muted-foreground/30",
};
