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
  { value: "off", label: msg({ context: "reasoning level" })`Off` },
  { value: "minimal", label: msg({ context: "reasoning level" })`Minimal` },
  { value: "low", label: msg({ context: "reasoning level" })`Low` },
  { value: "medium", label: msg({ context: "reasoning level" })`Medium` },
  { value: "high", label: msg({ context: "reasoning level" })`High` },
  { value: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
  { value: "max", label: msg({ context: "reasoning level" })`Max` },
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
