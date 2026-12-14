import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type {
  NodeId,
  OrchestrationV2RemoteTaskChild,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { use } from "react";

import { SideThreadsOpenContext, useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useClientSettings } from "../../hooks/useSettings";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { TimelineRowCtx } from "./timelineRowContext";
import { subagentReturnTarget } from "./V2LifecycleRow.logic";

export interface SubagentReturnAction {
  /** The "Open subagent updates directly" trial: the chip opens the child, never its card. */
  readonly direct: boolean;
  /** Reveals the launch card, or opens the known child when the card is not loaded. */
  readonly onActivate: (() => void) | undefined;
  readonly onHighlight: ((highlighted: boolean) => void) | undefined;
  /** The launch card's own opening handlers, so the click's intent and access apply alike. */
  readonly openProps: ReturnType<ReturnType<typeof useSideThreadTrigger>> | undefined;
}

/**
 * What a subagent's update chip does (`subagentReturnTarget` decides where it may go). The direct
 * trial opens the child the way its card does. Retire whichever mode Henry does not keep, with
 * the setting.
 */
export function useSubagentReturnAction(input: {
  readonly parentRef: ScopedThreadRef;
  readonly subagentId: NodeId | null;
  readonly childThreadId: ThreadId | null;
  readonly remote: OrchestrationV2RemoteTaskChild | undefined;
  readonly title: string | null;
}): SubagentReturnAction {
  const ctx = use(TimelineRowCtx);
  const direct = useClientSettings((settings) => settings.openSubagentUpdatesDirectly);
  const remoteOpener = useLinkedThreadOpener(input.parentRef, input.remote, input.title);
  const trigger = useSideThreadTrigger();
  const canOpen = use(SideThreadsOpenContext);
  const { subagentId, childThreadId } = input;
  const target = subagentReturnTarget({
    direct,
    known: subagentId !== null,
    canOpen,
    findCard: () => subagentId !== null && ctx.hasSubagentCard(subagentId),
    hasLocalChild: childThreadId !== null,
    hasRemoteOpener: remoteOpener !== null,
  });
  const none = { direct, onActivate: undefined, onHighlight: undefined, openProps: undefined };
  if (subagentId === null) return none;
  const onHighlight = target.highlight
    ? (highlighted: boolean) => ctx.onHighlightSubagentCard(subagentId, highlighted)
    : undefined;
  if (target.action === "jump") {
    return {
      ...none,
      onActivate: () => ctx.onJumpToSubagentCard(subagentId, canOpen ? childThreadId : null),
      onHighlight,
    };
  }
  if (target.action !== "open") return { ...none, onHighlight };
  const open =
    childThreadId !== null
      ? (intent: SideThreadOpenIntent) => ctx.onOpenThread(childThreadId, undefined, intent)
      : remoteOpener?.open;
  if (open === undefined) return none;
  // A task on a connected linked environment opens there, on the main screen only.
  const panel = childThreadId !== null || remoteOpener?.mode === "linked";
  return { ...none, openProps: trigger(open, { panel }) };
}
