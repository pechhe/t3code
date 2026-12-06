/* oxlint-disable t3code/no-untranslated-copy -- Fork-only thread-hygiene banner has no translations yet. */
import { FileOutputIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  dismissThreadHygieneForSession,
  resolveThreadHygieneBannerState,
  THREAD_HYGIENE_HANDOFF_PROMPT,
  type ThreadHygieneEligibilityInput,
  type ThreadHygieneProjectionInput,
} from "./threadHygiene.logic";

export interface ThreadHygieneBannerInput {
  readonly threadKey: string;
  readonly eligibility: ThreadHygieneEligibilityInput;
  readonly projection: ThreadHygieneProjectionInput | null | undefined;
  readonly onDraftHandoff: (prompt: string) => void;
  readonly onFreshSession?: (() => void) | undefined;
}

/** Soft composer nudge to hand off long or repeatedly compacted threads to a fresh thread. */
export function useThreadHygieneBannerItem(
  input: ThreadHygieneBannerInput,
): ComposerBannerStackItem | null {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const state = resolveThreadHygieneBannerState({
    threadKey: input.threadKey,
    eligibility: input.eligibility,
    projection: input.projection,
    localDismissedKey: dismissedKey,
    hasFreshSessionAction: input.onFreshSession !== undefined,
  });
  if (!state) return null;

  const dismiss = () => {
    dismissThreadHygieneForSession(state.dismissKey);
    setDismissedKey(state.dismissKey);
  };

  return {
    id: `thread-hygiene:${state.dismissKey}`,
    variant: "info",
    icon: <FileOutputIcon />,
    title: state.summary,
    description: "Hand off state to a fresh thread.",
    actions: (
      <>
        {state.showFreshSessionAction && input.onFreshSession ? (
          <Button
            size="xs"
            variant="ghost"
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              input.onFreshSession?.();
              dismiss();
            }}
          >
            Start fresh
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="outline"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            input.onDraftHandoff(THREAD_HYGIENE_HANDOFF_PROMPT);
            dismiss();
          }}
        >
          Draft handoff
        </Button>
      </>
    ),
    dismissLabel: "Dismiss long-thread reminder",
    onDismiss: dismiss,
  };
}
