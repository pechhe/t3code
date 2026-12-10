import {
  CommandId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export class OrchestratorDispatchError extends Schema.TaggedError<OrchestratorDispatchError>()(
  "OrchestratorDispatchError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

export class OrchestratorProjectionError extends Schema.TaggedError<OrchestratorProjectionError>()(
  "OrchestratorProjectionError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to load orchestration projection for thread ${this.threadId}.`;
  }
}

export interface OrchestrationDispatchDeps {
  readonly projectionStore: ProjectionStoreV2Shape;
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => (
    event: Omit<OrchestrationV2DomainEvent, "id">,
  ) => Effect.Effect<unknown, OrchestratorDispatchError>;
}

export type NextTurnItemOrdinal = (
  projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
) => Effect.Effect<number, OrchestratorProjectionError>;
