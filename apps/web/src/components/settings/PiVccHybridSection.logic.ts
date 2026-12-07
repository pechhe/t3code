import {
  PI_VCC_HYBRID_MODEL_PATTERN,
  PI_VCC_HYBRID_THINKING_LEVELS,
  type PiVccHybridThinking,
} from "@t3tools/contracts";
import { msg } from "gt-react";

export const SESSION_EFFORT_VALUE = "__session__";

const THINKING_SET: ReadonlySet<string> = new Set(PI_VCC_HYBRID_THINKING_LEVELS);

export const PI_VCC_HYBRID_THINKING_OPTIONS = [
  { value: SESSION_EFFORT_VALUE, label: msg("Session effort") },
  { value: "off", label: msg("Off", { $context: "reasoning level" }) },
  { value: "minimal", label: msg("Minimal", { $context: "reasoning level" }) },
  { value: "low", label: msg("Low", { $context: "reasoning level" }) },
  { value: "medium", label: msg("Medium", { $context: "reasoning level" }) },
  { value: "high", label: msg("High", { $context: "reasoning level" }) },
  { value: "xhigh", label: msg("Extra High", { $context: "reasoning level" }) },
  { value: "max", label: msg("Max", { $context: "reasoning level" }) },
] as const;

export function thinkingToSelectValue(thinking: PiVccHybridThinking | null): string {
  return thinking ?? SESSION_EFFORT_VALUE;
}

export function selectValueToThinking(value: string): PiVccHybridThinking | null | undefined {
  if (value === SESSION_EFFORT_VALUE) return null;
  if (THINKING_SET.has(value)) return value as PiVccHybridThinking;
  return undefined;
}

export function isValidVccHybridModelSlug(slug: string): boolean {
  return PI_VCC_HYBRID_MODEL_PATTERN.test(slug);
}

export function filterVccHybridModelOptions<T extends { readonly slug: string }>(
  options: ReadonlyArray<T>,
): T[] {
  return options.filter((option) => isValidVccHybridModelSlug(option.slug));
}

export function resolveVccHybridModelTriggerLabel(
  model: string | null,
  options: ReadonlyArray<{ readonly slug: string }>,
  sessionModelLabel: string,
): string | undefined {
  if (model === null) return sessionModelLabel;
  return options.some((option) => option.slug === model) ? undefined : model;
}
