import { ArrowDownIcon, ArrowUpIcon, PencilIcon, PlusIcon, StarIcon, XIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useEffect, useRef, useState } from "react";
import {
  compactAtBounds,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import { type CustomModelDefinition, normalizeCustomModelSlug } from "@t3tools/shared/model";

import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { sortModelsForProviderInstance } from "../../modelOrdering";
import { MAX_CUSTOM_MODEL_LENGTH } from "../../modelSelection";
import { getCustomModelLabel, saveModelLabel, selectModelSlotLabels } from "../chat/modelLabels";
import { InlineModelRenameInput } from "../chat/ModelListRow";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getDisplayModelName } from "../chat/providerIconUtils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CustomModelEditor } from "./CustomModelEditor";

const CUSTOM_MODEL_PLACEHOLDER_BY_KIND: Partial<Record<ProviderDriverKind, string>> = {
  [ProviderDriverKind.make("codex")]: "gpt-6.7-codex-ultra-preview",
  [ProviderDriverKind.make("claudeAgent")]: "claude-sonnet-5",
  [ProviderDriverKind.make("cursor")]: "claude-sonnet-4-6",
  [ProviderDriverKind.make("opencode")]: "openai/gpt-5",
  [ProviderDriverKind.make("pi")]: "anthropic/claude-sonnet-5",
};

const FILTER_THRESHOLD = 8;

// The floor depends on the provider, not the model's window; any positive window yields it.
function minCompactAtForDriver(driverKind: ProviderDriverKind | null): number {
  return (driverKind === null ? null : compactAtBounds(driverKind, 1_000_000)?.min) ?? 100_000;
}

function CompactAtInput({
  model,
  minCompactAt,
  compactAt,
  disabled,
  onCommit,
}: {
  readonly model: ServerProviderModel;
  readonly minCompactAt: number;
  readonly compactAt: number | null;
  readonly disabled: boolean;
  readonly onCommit: (compactAt: number | null) => void;
}) {
  const gt = useGT();
  const stored = compactAt === null ? "" : String(Math.round(compactAt / 1000));
  // Null while the user isn't editing, so the box follows the saved value.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const thousands = Number.parseInt(draft ?? stored, 10);
    setDraft(null);
    if (!Number.isFinite(thousands) || thousands <= 0) {
      if (compactAt !== null) onCommit(null);
      return;
    }
    const next = Math.max(minCompactAt, thousands * 1000);
    if (next !== compactAt) onCommit(next);
  };
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0 items-center gap-1" />}>
        <Input
          size="sm"
          inputMode="numeric"
          className="w-16"
          value={draft ?? stored}
          disabled={disabled}
          placeholder={gt("default", { $context: "compact-at placeholder" })}
          spellCheck={false}
          aria-label={gt("Compact {name} at, in thousands of tokens", { name: model.name })}
          onChange={(event) => setDraft(event.target.value.replace(/\D/g, ""))}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <span className="text-2xs text-muted-foreground/70">k</span>
      </TooltipTrigger>
      <TooltipPopup side="top">
        <T>
          Compact at this many thousand tokens, for threads on this model. Lowest{" "}
          <Var>{minCompactAt / 1000}</Var>k. A thread's own point overrides it.
        </T>
      </TooltipPopup>
    </Tooltip>
  );
}

const PROVIDER_ALIAS_SLUGS = new Set(["default", "auto"]);

function hasReasoningControl(model: ServerProviderModel): boolean {
  return (model.capabilities?.optionDescriptors ?? []).some(isReasoningControl);
}

// Reasoning is the norm, so only its absence is labeled, and only when other models have it.
// Custom and null capabilities are fallbacks or user-written, not discovered, so they prove nothing.
// Alias slugs ("default", Cursor's "auto") defer to the provider's own model choice, so reasoning is unknown.
function describeModelCapabilities(
  model: ServerProviderModel,
  flagMissingReasoning: boolean,
  resolve: MessageResolver,
): string[] {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const labels: string[] = [];
  const hasFastMode = descriptors.some(
    (descriptor) =>
      descriptor.id === "fastMode" ||
      (descriptor.id === "serviceTier" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "fast" || option.label === "Fast")),
  );
  if (hasFastMode) labels.push(resolve(msg("Fast mode")));
  if (
    flagMissingReasoning &&
    !model.isCustom &&
    model.capabilities &&
    !PROVIDER_ALIAS_SLUGS.has(model.slug) &&
    !hasReasoningControl(model)
  ) {
    labels.push(resolve(msg("No reasoning")));
  }
  return labels;
}

function groupModelsForDisplay<T extends { readonly slug: string; readonly isCustom: boolean }>(
  models: ReadonlyArray<T>,
  options: {
    readonly favoriteModels: ReadonlySet<string>;
    readonly hiddenModels: ReadonlySet<string>;
    readonly modelOrder: ReadonlyArray<string>;
  },
): T[] {
  const ordered = sortModelsForProviderInstance(models, {
    favoriteModels: options.favoriteModels,
    groupFavorites: true,
    modelOrder: options.modelOrder,
  });
  const isHidden = (model: T) => !model.isCustom && options.hiddenModels.has(model.slug);
  return [
    ...ordered.filter((model) => options.favoriteModels.has(model.slug)),
    ...ordered.filter((model) => !options.favoriteModels.has(model.slug) && !isHidden(model)),
    ...ordered.filter((model) => !options.favoriteModels.has(model.slug) && isHidden(model)),
  ];
}

function nextHiddenModelsForBulkToggle(
  models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
  hiddenModels: ReadonlyArray<string>,
): string[] {
  const builtInSlugs = models.filter((model) => !model.isCustom).map((model) => model.slug);
  const builtInSlugSet = new Set(builtInSlugs);
  const allBuiltInModelsHidden = builtInSlugs.every((slug) => hiddenModels.includes(slug));

  if (allBuiltInModelsHidden) {
    return hiddenModels.filter((slug) => !builtInSlugSet.has(slug));
  }

  return [...new Set([...hiddenModels, ...builtInSlugs])];
}

interface ProviderModelsSectionProps {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind | null;
  readonly providerDisplayName?: string | undefined;
  readonly providerAccentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly canManageCustomModels: boolean;
  readonly canWritePreferences?: boolean;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  /** Per-model compact-at points, in tokens. Offered only where the provider supports one. */
  readonly compactAtByModel?: Readonly<Record<string, number>> | undefined;
  readonly onCompactAtChange?: ((slug: string, compactAt: number | null) => void) | undefined;
  /** Resolves true once the custom models are saved. */
  readonly onChange: (next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
}

export function ProviderModelsSection({
  instanceId,
  driverKind,
  providerDisplayName,
  providerAccentColor,
  acpRegistryAgentId,
  acpRegistryIconUrl,
  models,
  customModels,
  canManageCustomModels,
  canWritePreferences = true,
  hiddenModels,
  favoriteModels,
  modelOrder,
  compactAtByModel,
  onCompactAtChange,
  onChange,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
}: ProviderModelsSectionProps) {
  const gt = useGT();
  const slotLabels = useClientSettings(selectModelSlotLabels);
  const [input, setInput] = useState("");
  const [isAdding, setIsAdding] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const addAttemptRef = useRef(0);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const [renamingSlug, setRenamingSlug] = useState<string | null>(null);
  const editAttemptRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollToSlugRef = useRef<string | null>(null);
  // A row toggled on its own keeps its placement until a bulk toggle or remount regroups the list.
  const [heldPlacements, setHeldPlacements] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const hiddenModelSet = new Set(hiddenModels);
  const favoriteModelSet = new Set(favoriteModels);
  const reportedSlugs = new Set(models.map((model) => model.slug));
  // A favorite the provider no longer reports (disabled, signed out, model removed)
  // still needs a row, or its star could never be cleared.
  const unreportedFavoriteModels = favoriteModels.flatMap((slug): ServerProviderModel[] =>
    reportedSlugs.has(slug) ? [] : [{ slug, name: slug, isCustom: false, capabilities: null }],
  );
  const listedModels = [...models, ...unreportedFavoriteModels];
  const placedHiddenSet = new Set(
    listedModels
      .filter((model) => heldPlacements.get(model.slug) ?? hiddenModelSet.has(model.slug))
      .map((model) => model.slug),
  );
  const displayModels = groupModelsForDisplay(listedModels, {
    favoriteModels: favoriteModelSet,
    hiddenModels: placedHiddenSet,
    modelOrder,
  });
  const favoriteCount = displayModels.filter((model) => favoriteModelSet.has(model.slug)).length;
  const hiddenCount = displayModels.filter(
    (model) => !model.isCustom && hiddenModelSet.has(model.slug),
  ).length;
  const flagMissingReasoning = models.some(hasReasoningControl);
  const showFilter = models.length > FILTER_THRESHOLD;
  const normalizedFilter = filter.trim().toLowerCase();
  const isFiltering = showFilter && normalizedFilter.length > 0;
  const visibleModels = isFiltering
    ? displayModels.filter((model) => {
        const customLabel = getCustomModelLabel(slotLabels, instanceId, model.slug);
        return (
          model.name.toLowerCase().includes(normalizedFilter) ||
          model.slug.toLowerCase().includes(normalizedFilter) ||
          (customLabel !== undefined && customLabel.toLowerCase().includes(normalizedFilter))
        );
      })
    : displayModels;

  // A model added or moved lands in a later commit, so each commit looks for the pending row.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the pending model's DOM row into view once a later commit renders it
  useEffect(() => {
    const slug = scrollToSlugRef.current;
    if (slug === null) return;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-model-slug="${CSS.escape(slug)}"]`,
    );
    if (!row) return;
    scrollToSlugRef.current = null;
    row.scrollIntoView({ block: "nearest" });
  });

  // Derive after the effect and use hiddenModels directly to preserve the editor's option-array cache.
  const builtInModels = models.filter((model) => !model.isCustom);
  const allBuiltInModelsHidden =
    builtInModels.length > 0 && builtInModels.every((model) => hiddenModels.includes(model.slug));

  const handleAdd = async () => {
    if (!canManageCustomModels || driverKind === "antigravity" || isSaving) return;
    const normalized = normalizeCustomModelSlug(input);
    if (!normalized) {
      setError(gt("Enter a model slug."));
      return;
    }
    if (models.some((model) => !model.isCustom && model.slug === normalized)) {
      setError(gt("That model is already built in."));
      return;
    }
    if (normalized.length > MAX_CUSTOM_MODEL_LENGTH) {
      setError(
        gt("Model slugs must be {max} characters or less.", { max: MAX_CUSTOM_MODEL_LENGTH }),
      );
      return;
    }
    if (customModels.some((entry) => entry.slug === normalized)) {
      setError(gt("That custom model is already saved."));
      return;
    }

    addAttemptRef.current += 1;
    const attempt = addAttemptRef.current;
    setIsSaving(true);
    const saved = await onChange([
      ...customModels,
      { slug: normalized, name: normalized, capabilities: null },
    ]);
    setIsSaving(false);
    // Cancel bumps the attempt, so a late save cannot close the draft opened after it.
    if (!saved || attempt !== addAttemptRef.current) return;
    scrollToSlugRef.current = normalized;
    setFilter("");
    setInput("");
    setError(null);
    setIsAdding(false);
  };

  const cancelAdd = () => {
    addAttemptRef.current += 1;
    setInput("");
    setError(null);
    setIsAdding(false);
  };

  const handleRemove = (slug: string) => {
    if (!canManageCustomModels) return;
    if (editingSlug === slug) {
      editAttemptRef.current += 1;
      setEditingSlug(null);
    }
    void onChange(customModels.filter((entry) => entry.slug !== slug));
    onModelOrderChange(modelOrder.filter((model) => model !== slug));
    onFavoriteModelsChange(favoriteModels.filter((model) => model !== slug));
    setError(null);
  };

  const handleSaveEdit = async (next: CustomModelDefinition) => {
    if (!canManageCustomModels) return;
    const attempt = ++editAttemptRef.current;
    const saved = await onChange(
      customModels.map((entry) => (entry.slug === next.slug ? next : entry)),
    );
    if (saved && attempt === editAttemptRef.current) setEditingSlug(null);
  };

  const setHidden = (slug: string, hidden: boolean) => {
    if (!canWritePreferences || hidden === hiddenModelSet.has(slug)) return;
    setHeldPlacements((current) =>
      current.has(slug) ? current : new Map(current).set(slug, hiddenModelSet.has(slug)),
    );
    onHiddenModelsChange(
      hidden ? [...hiddenModels, slug] : hiddenModels.filter((model) => model !== slug),
      [slug],
    );
  };

  const handleToggleFavorite = (slug: string) => {
    if (!canWritePreferences) return;
    onToggleFavorite(slug);
  };

  const groupOf = (model: (typeof displayModels)[number]) =>
    favoriteModelSet.has(model.slug)
      ? "favorite"
      : !model.isCustom && placedHiddenSet.has(model.slug)
        ? "hidden"
        : "visible";
  const handleMove = (slug: string, direction: -1 | 1) => {
    if (!canWritePreferences) return;
    const index = displayModels.findIndex((model) => model.slug === slug);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= displayModels.length) return;
    if (groupOf(displayModels[index]!) !== groupOf(displayModels[nextIndex]!)) return;
    const next = displayModels.map((model) => model.slug);
    [next[index], next[nextIndex]] = [next[nextIndex]!, next[index]!];
    onModelOrderChange(next);
  };

  const handleToggleEdit = useStableCallback((slug: string) => {
    if (!canManageCustomModels) return;
    editAttemptRef.current += 1;
    setEditingSlug((current) => (current === slug ? null : slug));
  });
  const handleStartRename = useStableCallback((slug: string) => {
    if (!canWritePreferences) return;
    setRenamingSlug(slug);
  });
  const handleCommitRename = useStableCallback((slug: string, nextName: string) => {
    const model = displayModels.find((candidate) => candidate.slug === slug);
    saveModelLabel({
      slotLabels,
      instanceId,
      slug,
      nextName,
      ...(model ? { defaultNames: [model.name, getDisplayModelName(model)] } : {}),
    });
    setRenamingSlug(null);
  });
  const handleCancelRename = useStableCallback(() => {
    setRenamingSlug(null);
  });
  const rowHandlers = {
    onToggleFavorite: useStableCallback(handleToggleFavorite),
    onMove: useStableCallback(handleMove),
    onSetHidden: useStableCallback(setHidden),
    onToggleEdit: handleToggleEdit,
    onStartRename: handleStartRename,
    onCommitRename: handleCommitRename,
    onCancelRename: handleCancelRename,
    onRemove: useStableCallback(handleRemove),
  };

  const renderRow = (model: (typeof displayModels)[number]) => {
    const group = groupOf(model);
    const index = displayModels.indexOf(model);
    const previousModel = displayModels[index - 1];
    const nextModel = displayModels[index + 1];
    return (
      <ProviderModelRow
        key={`${instanceId}:${model.slug}`}
        driverKind={driverKind}
        providerDisplayName={providerDisplayName}
        providerAccentColor={providerAccentColor}
        acpRegistryAgentId={acpRegistryAgentId}
        acpRegistryIconUrl={acpRegistryIconUrl}
        model={model}
        customLabel={getCustomModelLabel(slotLabels, instanceId, model.slug)}
        isRenaming={renamingSlug === model.slug}
        isHidden={!model.isCustom && hiddenModelSet.has(model.slug)}
        isFavorite={group === "favorite"}
        canMoveUp={!isFiltering && previousModel !== undefined && groupOf(previousModel) === group}
        canMoveDown={!isFiltering && nextModel !== undefined && groupOf(nextModel) === group}
        isFiltering={isFiltering}
        flagMissingReasoning={flagMissingReasoning}
        canWritePreferences={canWritePreferences}
        canManageCustomModels={canManageCustomModels}
        compactAt={compactAtByModel?.[model.slug] ?? null}
        {...rowHandlers}
        onCompactAtChange={onCompactAtChange}
      />
    );
  };

  const groupLabel = (label: string, isFirst: boolean) => (
    <div className={cn("px-2 pb-1.5 text-2xs text-muted-foreground", isFirst ? "pt-1" : "pt-5")}>
      {label}
    </div>
  );

  return (
    <div className="lg:flex lg:h-full lg:min-h-0 lg:flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {showFilter ? (
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (!filter && !event.repeat) return;
              event.stopPropagation();
              setFilter("");
            }}
            placeholder={gt("Filter models")}
            size="sm"
            className="w-56 max-w-full"
            spellCheck={false}
            aria-label={gt("Filter models")}
          />
        ) : null}
        <div className="flex items-center gap-2">
          {builtInModels.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                setHeldPlacements(new Map());
                onHiddenModelsChange(
                  nextHiddenModelsForBulkToggle(models, hiddenModels),
                  builtInModels.map((model) => model.slug),
                );
              }}
            >
              {allBuiltInModelsHidden ? gt("Enable all") : gt("Disable all")}
            </Button>
          ) : null}
          <span className="text-xs text-muted-foreground">
            {gt("{count, plural, one {{count} model} other {{count} models}}", {
              count: models.length,
            })}
            {favoriteCount > 0
              ? ` · ${gt("{count, plural, one {{count} favorite} other {{count} favorites}}", {
                  count: favoriteCount,
                })}`
              : ""}
            {hiddenCount > 0
              ? ` · ${gt("{count, plural, other {{count} hidden}}", { count: hiddenCount })}`
              : ""}
          </span>
        </div>
        {driverKind !== "antigravity" && !isAdding ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            // The ghost padding would inset the label from the column edge the toggles align to.
            className="-me-2 ml-auto"
            onClick={() => setIsAdding(true)}
          >
            <PlusIcon className="size-3" />
            <T>Add custom model</T>
          </Button>
        ) : null}
      </div>
      <div
        ref={listRef}
        className="mt-2 -mx-2 max-h-64 overflow-y-auto lg:max-h-none lg:min-h-0 lg:flex-1"
      >
        {visibleModels.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            {isFiltering ? gt("No models match.") : gt("No models reported for this provider yet.")}
          </p>
        ) : null}
        {visibleModels.map((model, index) => {
          const group = groupOf(model);
          const previous = visibleModels[index - 1];
          const startsGroup = previous === undefined || groupOf(previous) !== group;
          const editingEntry =
            canManageCustomModels && model.isCustom && editingSlug === model.slug
              ? customModels.find((entry) => entry.slug === model.slug)
              : undefined;
          return (
            <div key={`${instanceId}:${model.slug}:group`}>
              {startsGroup && favoriteCount > 0 && group === "favorite"
                ? groupLabel(gt("Favorites"), index === 0)
                : null}
              {startsGroup && favoriteCount > 0 && group === "visible"
                ? groupLabel(gt("All", { $context: "group of all visible models" }), index === 0)
                : null}
              {startsGroup && group === "hidden"
                ? groupLabel(gt("Hidden from picker"), index === 0)
                : null}
              {renderRow(model)}
              {editingEntry ? (
                <CustomModelEditor
                  key={`${instanceId}:${model.slug}:editor`}
                  instanceId={instanceId}
                  driverKind={driverKind}
                  entry={editingEntry}
                  builtInModels={builtInModels}
                  onSave={(next) => void handleSaveEdit(next)}
                  onDraftChange={() => {
                    editAttemptRef.current += 1;
                  }}
                  onCancel={() => {
                    editAttemptRef.current += 1;
                    setEditingSlug(null);
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>

      {driverKind === "antigravity" || !canManageCustomModels ? null : isAdding ? (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <Input
            id={`provider-instance-${instanceId}-custom-model`}
            size="sm"
            autoFocus
            readOnly={isSaving}
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelAdd();
                return;
              }
              if (event.key !== "Enter") return;
              event.preventDefault();
              void handleAdd();
            }}
            placeholder={driverKind ? CUSTOM_MODEL_PLACEHOLDER_BY_KIND[driverKind] : "model-slug"}
            spellCheck={false}
          />
          <div className="flex shrink-0 gap-2">
            <Button size="sm" variant="outline" disabled={isSaving} onClick={handleAdd}>
              {gt("Add", { $context: "verb, adds a custom model" })}
            </Button>
            <Button size="sm" variant="ghost" onClick={cancelAdd}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      ) : null}

      {driverKind !== "antigravity" && error ? (
        <p className="mt-2 text-xs text-destructive">{error}</p>
      ) : null}
    </div>
  );
}

const ProviderModelRow = memo(function ProviderModelRow({
  driverKind,
  providerDisplayName,
  providerAccentColor,
  acpRegistryAgentId,
  acpRegistryIconUrl,
  model,
  customLabel,
  isRenaming,
  isHidden,
  isFavorite,
  canMoveUp,
  canMoveDown,
  isFiltering,
  flagMissingReasoning,
  canWritePreferences,
  canManageCustomModels,
  compactAt,
  onCompactAtChange,
  onToggleFavorite,
  onMove,
  onSetHidden,
  onToggleEdit,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onRemove,
}: {
  readonly driverKind: ProviderDriverKind | null;
  readonly providerDisplayName?: string | undefined;
  readonly providerAccentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly model: ServerProviderModel;
  readonly customLabel: string | undefined;
  readonly isRenaming: boolean;
  readonly isHidden: boolean;
  readonly isFavorite: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly isFiltering: boolean;
  readonly flagMissingReasoning: boolean;
  readonly canWritePreferences: boolean;
  readonly canManageCustomModels: boolean;
  readonly compactAt: number | null;
  readonly onCompactAtChange: ((slug: string, compactAt: number | null) => void) | undefined;
  readonly onToggleFavorite: (slug: string) => void;
  readonly onMove: (slug: string, direction: -1 | 1) => void;
  readonly onSetHidden: (slug: string, hidden: boolean) => void;
  readonly onToggleEdit: (slug: string) => void;
  readonly onStartRename: (slug: string) => void;
  readonly onCommitRename: (slug: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onRemove: (slug: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const capLabels = describeModelCapabilities(model, flagMissingReasoning, m);
  const displayName = customLabel ?? model.name;
  const nameClassName = cn("text-xs", isHidden ? "text-muted-foreground" : "text-foreground/90");
  const pickerTooltip = model.isCustom
    ? gt("Custom models are always shown in the picker")
    : isHidden
      ? gt("Hidden from picker")
      : gt("Shown in picker");

  return (
    <div
      data-model-slug={model.slug}
      className={cn(
        "group grid h-7 items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/30",
        onCompactAtChange
          ? "grid-cols-[1.5rem_minmax(0,1fr)_auto_auto_minmax(5.5rem,auto)_auto]"
          : "grid-cols-[1.5rem_minmax(0,1fr)_auto_minmax(5.5rem,auto)_auto]",
        isHidden && "opacity-50",
      )}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-micro"
              variant="ghost-muted"
              disabled={!canWritePreferences}
              onClick={() => onToggleFavorite(model.slug)}
              aria-label={
                isFavorite
                  ? gt("Remove {name} from favorites", { name: displayName })
                  : gt("Add {name} to favorites", { name: displayName })
              }
            />
          }
        >
          <StarIcon className={cn("size-3", isFavorite && "fill-current text-warning")} />
        </TooltipTrigger>
        <TooltipPopup side="top">
          {isFavorite ? gt("Remove from favorites") : gt("Add to favorites")}
        </TooltipPopup>
      </Tooltip>
      <span className="flex min-w-0 items-center gap-2">
        {driverKind !== null ? (
          <ProviderInstanceIcon
            driverKind={driverKind}
            model={model.slug}
            subProvider={model.subProvider}
            displayName={providerDisplayName ?? driverKind}
            accentColor={providerAccentColor}
            acpRegistryAgentId={acpRegistryAgentId}
            acpRegistryIconUrl={acpRegistryIconUrl}
            showBadge={false}
            className="size-3.5 shrink-0"
            iconClassName="size-3.5"
          />
        ) : null}
        {isRenaming ? (
          <InlineModelRenameInput
            key={model.slug}
            initialValue={displayName}
            placeholder={model.name}
            hasCustomLabel={customLabel !== undefined}
            inputClassName="h-5.5 text-xs"
            onCommit={(nextName) => onCommitRename(model.slug, nextName)}
            onCancel={onCancelRename}
          />
        ) : (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="min-w-0 overflow-hidden"
                    onDoubleClick={
                      canWritePreferences ? () => onStartRename(model.slug) : undefined
                    }
                  />
                }
              >
                <span className="flex min-w-0 items-baseline gap-2 overflow-hidden">
                  <span className={cn(nameClassName, "max-w-full shrink-0 truncate")}>
                    {displayName}
                  </span>
                  {displayName !== model.slug ? (
                    <code className="truncate font-mono text-2xs text-muted-foreground/70">
                      {model.slug}
                    </code>
                  ) : null}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top" align="start">
                <div>{displayName}</div>
                {customLabel !== undefined && customLabel !== model.name ? (
                  <div className="text-2xs text-muted-foreground">
                    {gt("Default: {name}", { name: model.name })}
                  </div>
                ) : null}
                {displayName !== model.slug ? (
                  <code className="font-mono text-2xs text-muted-foreground">{model.slug}</code>
                ) : null}
              </TooltipPopup>
            </Tooltip>
            {model.isCustom ? (
              <span className="shrink-0 text-2xs text-muted-foreground/70">
                {gt("custom", { $context: "badge, user-added model" })}
              </span>
            ) : null}
          </>
        )}
      </span>
      <span className="text-2xs text-muted-foreground/70">
        {capLabels.length > 0 ? (
          <span className="hidden sm:inline">{capLabels.join(" · ")}</span>
        ) : null}
      </span>
      {onCompactAtChange ? (
        <CompactAtInput
          model={model}
          minCompactAt={minCompactAtForDriver(driverKind)}
          compactAt={compactAt}
          disabled={!canWritePreferences}
          onCommit={(next) => onCompactAtChange(model.slug, next)}
        />
      ) : null}
      <span className="flex shrink-0 items-center justify-end gap-0.5">
        {!model.isCustom && canWritePreferences && !isRenaming ? (
          <span className="inline-flex opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt("Rename {name}", { name: displayName })}
                    onClick={() => onStartRename(model.slug)}
                  />
                }
              >
                <PencilIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Rename model</T>
              </TooltipPopup>
            </Tooltip>
          </span>
        ) : null}
        {!isHidden && !isFiltering ? (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    disabled={!canWritePreferences || !canMoveUp}
                    onClick={() => onMove(model.slug, -1)}
                    aria-label={gt("Move {name} up", { name: displayName })}
                  />
                }
              >
                <ArrowUpIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Move up</T>
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    disabled={!canWritePreferences || !canMoveDown}
                    onClick={() => onMove(model.slug, 1)}
                    aria-label={gt("Move {name} down", { name: displayName })}
                  />
                }
              >
                <ArrowDownIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Move down</T>
              </TooltipPopup>
            </Tooltip>
          </>
        ) : null}
        {model.isCustom ? (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    disabled={!canManageCustomModels}
                    aria-label={gt("Edit {name}", { name: model.slug })}
                    onClick={() => onToggleEdit(model.slug)}
                  />
                }
              >
                <PencilIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Edit name and options</T>
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    disabled={!canManageCustomModels}
                    aria-label={gt("Remove {name}", { name: model.slug })}
                    onClick={() => onRemove(model.slug)}
                  />
                }
              >
                <XIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Remove custom model</T>
              </TooltipPopup>
            </Tooltip>
          </>
        ) : null}
      </span>
      {/* Disabled switches receive no pointer events; wrap the tooltip trigger. */}
      <Tooltip>
        <TooltipTrigger render={<span className="flex shrink-0 items-center" />}>
          <Switch
            size="sm"
            checked={!isHidden}
            disabled={!canWritePreferences || model.isCustom}
            onCheckedChange={(checked) => onSetHidden(model.slug, !checked)}
            aria-label={gt("Show {name} in the model picker", { name: model.name })}
          />
        </TooltipTrigger>
        <TooltipPopup side="top">{pickerTooltip}</TooltipPopup>
      </Tooltip>
    </div>
  );
});
