import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { useHandleNewThread } from "./useHandleNewThread";
import { useScratchProject } from "./useScratchProject";

/**
 * New thread, from the sidebar button. It starts with no project chosen, so it never lands
 * in the wrong one by default; the composer waits until a project chip, or No project, is picked. A machine that offers no scratch folder starts in the current project instead.
 */
export function useStartNewThread() {
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const { scratchEnvironmentId, newThreadEnvironmentId, startScratchThread } = useScratchProject();

  return async () => {
    const environmentId =
      newThreadEnvironmentId() ??
      scratchEnvironmentId(activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null);
    if (environmentId !== null) {
      await startScratchThread(environmentId, { projectUnchosen: true });
      return;
    }
    await startNewThreadFromContext({
      activeDraftThread,
      activeThread: activeThread ?? undefined,
      defaultProjectRef,
      handleNewThread,
    });
  };
}
