import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const OrchestrationV2ThreadRunCheckpoint = Schema.Struct({
  phase: TrimmedNonEmptyString,
  note: Schema.optional(TrimmedNonEmptyString),
  at: IsoDateTime,
});
export type OrchestrationV2ThreadRunCheckpoint = typeof OrchestrationV2ThreadRunCheckpoint.Type;

export const OrchestrationV2ThreadRunState = Schema.Literals(["active", "paused", "attention"]);
export type OrchestrationV2ThreadRunState = typeof OrchestrationV2ThreadRunState.Type;

const runDeadlineFields = {
  deadlineAt: Schema.optional(IsoDateTime),
  namedDeadline: Schema.optional(Schema.Literal(true)),
  deadlineWrapUpSent: Schema.optional(Schema.Literal(true)),
  drainingParkedWake: Schema.optional(Schema.Literal(true)),
};

export const DEFAULT_AUTONOMOUS_RUN_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export function autonomousRunDeadlineAt(run: {
  readonly deadlineAt?: string | undefined;
  readonly ceilingSince: string;
}): string {
  return (
    run.deadlineAt ??
    DateTime.formatIso(
      DateTime.makeUnsafe(Date.parse(run.ceilingSince) + DEFAULT_AUTONOMOUS_RUN_DURATION_MS),
    )
  );
}

export const runDeadlineStartFields = {
  deadlineAt: Schema.optional(
    IsoDateTime.check(
      Schema.makeFilter((value) =>
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
        Number.isFinite(Date.parse(value))
          ? true
          : "Use an ISO date-time with a time zone offset for deadlineAt.",
      ),
    ),
  ),
  durationMinutes: Schema.optional(PositiveInt),
};

/** A thread's responsibility for an Arc, independent of Persistent mode. */
export const OrchestrationV2ThreadArcRun = Schema.Struct({
  arc: Schema.Struct({
    number: PositiveInt,
    ref: Schema.optional(TrimmedNonEmptyString),
  }),
  /** Forge numbers when this thread answers for only these Specs; absent means the whole Arc. */
  specs: Schema.optional(Schema.NonEmptyArray(PositiveInt)),
  /**
   * The lead's planned order of Spec numbers, revised at checkpoints. With `specs` it lists exactly
   * those; for a whole Arc it lists the members the lead means to take.
   */
  plan: Schema.optional(Schema.NonEmptyArray(PositiveInt)),
  /** The Spec the lead is working on; in `plan` when there is one, else in `specs`. */
  current: Schema.optional(PositiveInt),
  state: OrchestrationV2ThreadRunState,
  startedAt: IsoDateTime,
  /** The last advancing checkpoint or message from the owner; bounds the no-progress wakes. */
  progressAt: IsoDateTime,
  /** The start or the owner's last message; retained for older stored runs and shipped clients. */
  ceilingSince: IsoDateTime,
  ...runDeadlineFields,
  checkpoint: Schema.optional(OrchestrationV2ThreadRunCheckpoint),
  /** The owner's message resumed a stopped run; the next wake says what that may have left. */
  resumed: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2ThreadArcRun = typeof OrchestrationV2ThreadArcRun.Type;

/** Selected Specs retain the task kind and a readable label for shipped clients. */
export const OrchestrationV2ThreadAutonomousRun = Schema.Struct({
  kind: Schema.Literals(["spec", "task"]),
  spec: Schema.optional(
    Schema.Struct({
      number: PositiveInt,
      ref: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  label: Schema.optional(TrimmedNonEmptyString),
  specs: OrchestrationV2ThreadArcRun.fields.specs,
  plan: OrchestrationV2ThreadArcRun.fields.plan,
  current: OrchestrationV2ThreadArcRun.fields.current,
  state: OrchestrationV2ThreadRunState,
  startedAt: IsoDateTime,
  progressAt: IsoDateTime,
  ceilingSince: IsoDateTime,
  ...runDeadlineFields,
  checkpoint: Schema.optional(OrchestrationV2ThreadRunCheckpoint),
  resumed: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2ThreadAutonomousRun = typeof OrchestrationV2ThreadAutonomousRun.Type;

/** One consequential judgement call or assumption logged on a thread. */
export const OrchestrationV2ThreadDecisionInput = Schema.Struct({
  decision: TrimmedNonEmptyString,
  alternative: TrimmedNonEmptyString,
  why: TrimmedNonEmptyString,
  howToReverse: TrimmedNonEmptyString,
  source: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2ThreadDecisionInput = typeof OrchestrationV2ThreadDecisionInput.Type;

export const OrchestrationV2ThreadDecisionEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  decision: TrimmedNonEmptyString,
  alternative: TrimmedNonEmptyString,
  why: TrimmedNonEmptyString,
  howToReverse: TrimmedNonEmptyString,
  source: Schema.optional(TrimmedNonEmptyString),
  recordedAt: IsoDateTime,
  /** Marked on `op: "end"` so starting a subsequent run drops the ended run's entries while preserving pre-run entries. */
  endedRun: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2ThreadDecisionEntry = typeof OrchestrationV2ThreadDecisionEntry.Type;

const runFields = {
  arcRun: Schema.optional(OrchestrationV2ThreadArcRun),
  autonomousRun: Schema.optional(OrchestrationV2ThreadAutonomousRun),
  persistent: Schema.optional(Schema.Literal(true)),
};

export const shellRunFields = {
  ...runFields,
  awayOptOut: Schema.optional(Schema.Literal(true)),
};

export const appThreadRunFields = {
  ...runFields,
  /** Only turns admitted in this activation can trigger automatic recovery. */
  persistentActivation: Schema.optional(CommandId),
  /** Legacy preference, inert. */
  awayOptOut: Schema.optional(Schema.Literal(true)),
  decisionLog: Schema.optional(Schema.Array(OrchestrationV2ThreadDecisionEntry)),
};

/** Shared by the agent input and server command, whose arc and spec have different wire forms. */
export function runStartTargetError(target: {
  readonly arc?: unknown;
  readonly spec?: unknown;
  readonly label?: unknown;
  readonly specs?: readonly number[] | undefined;
}): string | undefined {
  const { arc, spec, specs, label } = target;
  const selection = arc === undefined && specs !== undefined;
  if (
    [arc !== undefined, spec !== undefined, label !== undefined, selection].filter(Boolean)
      .length !== 1
  ) {
    return "arc_run start requires one target: spec, standalone specs, arc (optional specs), or label.";
  }
  if (selection && (specs.length < 2 || new Set(specs).size !== specs.length)) {
    return "A standalone selection requires at least two distinct Spec numbers. Use spec for one.";
  }
  return undefined;
}

/** Starts, checkpoints, logs decisions on, pauses or ends the thread's autonomous/Arc run. */
export const OrchestrationV2ThreadArcRunCommand = Schema.Struct({
  type: Schema.Literal("thread.arc-run"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Legacy away operations decode but cannot opt in to Persistent mode. */
  op: Schema.Literals([
    "start",
    "checkpoint",
    "decision",
    "pause",
    "end",
    "away-off",
    "away-on",
    "persistent-on",
    "persistent-off",
  ]),
  arc: Schema.optional(OrchestrationV2ThreadArcRun.fields.arc),
  spec: Schema.optional(
    Schema.Struct({
      number: PositiveInt,
      ref: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  label: Schema.optional(TrimmedNonEmptyString),
  ...runDeadlineStartFields,
  specs: OrchestrationV2ThreadArcRun.fields.specs,
  plan: OrchestrationV2ThreadArcRun.fields.plan,
  /** Null clears the current Spec; absent leaves it as it is. */
  current: Schema.optional(Schema.NullOr(PositiveInt)),
  phase: Schema.optional(TrimmedNonEmptyString),
  note: Schema.optional(TrimmedNonEmptyString),
  decision: Schema.optional(OrchestrationV2ThreadDecisionInput),
});
export type OrchestrationV2ThreadArcRunCommand = typeof OrchestrationV2ThreadArcRunCommand.Type;

/**
 * Wakes an active Arc or autonomous run if stored state calls for it, decided under the thread's
 * lock so it cannot race a restart continuation, a Stop or the owner's own message.
 */
export const OrchestrationV2ThreadArcRunWakeCommand = Schema.Struct({
  type: Schema.Literal("thread.arc-run.wake"),
  commandId: CommandId,
  threadId: ThreadId,
  trigger: Schema.Literals(["event", "watchdog", "startup"]),
  deadlineOnly: Schema.optional(Schema.Literal(true)),
  stall: Schema.optional(
    Schema.Struct({
      childThreadId: ThreadId,
      title: TrimmedNonEmptyString,
      lastEventSequence: NonNegativeInt,
      quietMinutes: NonNegativeInt,
      openWork: Schema.Boolean,
    }),
  ),
  answersQuestion: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2ThreadArcRunWakeCommand =
  typeof OrchestrationV2ThreadArcRunWakeCommand.Type;
