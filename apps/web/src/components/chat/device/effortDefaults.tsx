import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { KeyboardEvent, ReactNode } from "react";
import {
  useEnvironmentModelPreferences,
  useUpdateEnvironmentModelPreferences,
} from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import type { TraitsSelectionInput } from "../TraitsPicker";

/** Makes an effort level the model's default; on the user's own default, clears it instead. */
export type EffortDefaultAction = { kind: "set" | "clear"; run: () => void };

/** The user's default for one option of the open model, and how to change it. */
export type ModelDefaults = {
  value: (optionId: string) => string | boolean | undefined;
  set: (optionId: string, value: string | null) => void;
};

export function useModelDefaults(
  environmentId: EnvironmentId | null | undefined,
  traits: TraitsSelectionInput | null,
): ModelDefaults | null {
  const { providerModelPreferences } = useEnvironmentModelPreferences(environmentId ?? null);
  const save = useUpdateEnvironmentModelPreferences(environmentId ?? null);
  const instanceId = traits?.instanceId;
  const model = traits?.model;
  if (!environmentId || !instanceId || !model) return null;
  const defaults = providerModelPreferences[instanceId]?.defaultOptions?.[model] ?? [];
  return {
    value: (optionId) => defaults.find((option) => option.id === optionId)?.value,
    set: (optionId, value) =>
      void save({
        setModelDefaultOption: { provider: instanceId, model, id: optionId, value },
      }),
  };
}

/** The `isDefault` and default action of one level, given the user's saved defaults. */
export function effortLevelDefaults(input: {
  defaults: ModelDefaults | null;
  optionId: string;
  descriptorId: string;
  choiceIds: ReadonlyArray<string>;
  isProviderDefault: boolean | undefined;
  pick: () => void;
}): { isDefault: boolean | undefined; defaultAction: EffortDefaultAction | undefined } {
  const { defaults } = input;
  const userDefault = defaults?.value(input.descriptorId);
  const hasUserDefault = input.choiceIds.some((id) => id === userDefault);
  return {
    isDefault: hasUserDefault ? input.optionId === userDefault : input.isProviderDefault,
    defaultAction: defaults
      ? input.optionId === userDefault
        ? { kind: "clear", run: () => defaults.set(input.descriptorId, null) }
        : {
            kind: "set",
            run: () => {
              defaults.set(input.descriptorId, input.optionId);
              input.pick();
            },
          }
      : undefined,
  };
}

/** D on a level makes it the default (or clears the user's own). */
export function onEffortDefaultKey(
  event: KeyboardEvent<HTMLButtonElement>,
  defaultAction: EffortDefaultAction | undefined,
) {
  if (event.key !== "d" || event.altKey || event.ctrlKey || event.metaKey || !defaultAction) return;
  event.preventDefault();
  defaultAction.run();
}

/** The hover button sits where the Default tag is, so the tag gives way to it. */
export function effortDefaultTagClassName(
  defaultAction: EffortDefaultAction | undefined,
  disabled: boolean | undefined,
) {
  return cn(
    "text-muted-foreground/70 text-xs",
    defaultAction && !disabled && "group-hover/level:invisible",
  );
}

/** A level row with its hover "Make default" / "Default ×" button. */
export function EffortDefaultActionRow(props: {
  row: ReactNode;
  label: string;
  selected: boolean;
  disabled: boolean | undefined;
  defaultAction: EffortDefaultAction | undefined;
}) {
  const gt = useGT();
  const { defaultAction } = props;
  if (!defaultAction || props.disabled) return props.row;
  return (
    <div className="group/level relative">
      {props.row}
      <button
        type="button"
        tabIndex={-1}
        aria-label={
          defaultAction.kind === "set"
            ? gt`Make ${{ name: props.label }} the default`
            : gt`Stop making ${{ name: props.label }} the default`
        }
        className={cn(
          "absolute top-1/2 hidden -translate-y-1/2 cursor-pointer rounded-sm px-1 text-muted-foreground text-xs hover:text-foreground group-hover/level:block",
          props.selected ? "right-7" : "right-2",
        )}
        onClick={defaultAction.run}
      >
        {defaultAction.kind === "set" ? gt`Make default` : gt`Default ×`}
      </button>
    </div>
  );
}
