import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2WorkspaceAttachment,
} from "@t3tools/contracts";
import { liveWorkspaceAttachments } from "@t3tools/shared/workspaceAttachments";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  type OrchestrationDispatchDeps,
} from "./OrchestrationDispatchSupport.ts";

function withWorkspaceAttachments(
  thread: OrchestrationV2AppThread,
  attachments: ReadonlyArray<OrchestrationV2WorkspaceAttachment>,
): OrchestrationV2AppThread {
  const { workspaceAttachments: _attachments, ...rest } = thread;
  return attachments.length === 0 ? rest : { ...rest, workspaceAttachments: attachments };
}

export function makeWorkspaceAttachmentDispatch({
  projectionStore,
  emit,
}: OrchestrationDispatchDeps) {
  const emitWorkspaceAttachments = Effect.fn("Orchestrator.emitWorkspaceAttachments")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
    thread: OrchestrationV2AppThread,
    attachments: ReadonlyArray<OrchestrationV2WorkspaceAttachment>,
  ) {
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: withWorkspaceAttachments(thread, attachments),
    });
  });

  const dispatchWorkspaceAttachmentUpdate = Effect.fn(
    "orchestrationV2.dispatch.workspaceAttachmentUpdate",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.workspace-attachment.update" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const refuse = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) return yield* refuse(`Thread ${command.threadId} is deleted.`);
    const attachments = thread.workspaceAttachments ?? [];
    const { change } = command;
    if (change.action === "attach") {
      const { attachment } = change;
      if (attachment.projectId === thread.projectId)
        return yield* refuse(
          "The thread's own project uses its primary workspace; hand the thread off to move it.",
        );
      const held = liveWorkspaceAttachments(thread).find(
        (candidate) => candidate.projectId === attachment.projectId,
      );
      if (held !== undefined)
        return yield* refuse(
          `The thread already holds ${held.workspacePath} in project ${attachment.projectId}.`,
        );
      return yield* emitWorkspaceAttachments(events, command, thread, [
        // A released workspace of the project, or an earlier record of this path, gives way.
        ...attachments.filter(
          (candidate) =>
            candidate.workspacePath !== attachment.workspacePath &&
            !(candidate.projectId === attachment.projectId && candidate.releasedAt !== null),
        ),
        {
          projectId: attachment.projectId,
          workspacePath: attachment.workspacePath,
          branch: attachment.branch,
          origin: attachment.origin,
          ...(attachment.attemptId === undefined ? {} : { attemptId: attachment.attemptId }),
          attachedAt: DateTime.formatIso(yield* DateTime.now),
          releasedAt: null,
        },
      ]);
    }
    const target = attachments.find(
      (candidate) => candidate.workspacePath === change.workspacePath,
    );
    if (target === undefined) return;
    if (change.action === "detach")
      return yield* emitWorkspaceAttachments(
        events,
        command,
        thread,
        attachments.filter((candidate) => candidate !== target),
      );
    if (target.releasedAt !== null) return;
    const releasedAt = DateTime.formatIso(yield* DateTime.now);
    yield* emitWorkspaceAttachments(
      events,
      command,
      thread,
      attachments.map((candidate) =>
        candidate === target ? { ...candidate, releasedAt } : candidate,
      ),
    );
  });

  // Deleted after the share change commits: the files of waiting messages it dismissed or dropped.

  return dispatchWorkspaceAttachmentUpdate;
}
