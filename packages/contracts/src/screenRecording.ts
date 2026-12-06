import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SCREEN_RECORDING_MAX_EVENTS = 120;
export const SCREEN_RECORDING_MAX_CONTEXT_SERIALIZED_CHARS = 32_000;

/**
 * UI element metadata captured at a pointer click or mark.
 * Intentionally omits element values so typed input and passwords are never recorded.
 */
export const ScreenRecordingElement = Schema.Struct({
  role: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  app: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
});
export type ScreenRecordingElement = typeof ScreenRecordingElement.Type;

export const ScreenRecordingPointerButton = Schema.Literals(["left", "right", "other"]);
export type ScreenRecordingPointerButton = typeof ScreenRecordingPointerButton.Type;

export const ScreenRecordingInteractionEvent = Schema.Struct({
  kind: Schema.Literals(["click", "mark"]),
  timeMs: NonNegativeInt.check(Schema.isLessThanOrEqualTo(120_000)),
  button: Schema.optionalKey(ScreenRecordingPointerButton),
  /** Normalised [0, 1] coordinates within the recorded display or window, when bounds were known. */
  x: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  y: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  element: Schema.optionalKey(ScreenRecordingElement),
});
export type ScreenRecordingInteractionEvent = typeof ScreenRecordingInteractionEvent.Type;

export const ScreenRecordingCaptureGap = Schema.Literals([
  "clicks-unavailable",
  "accessibility-unavailable",
  "bounds-unavailable",
  "shortcut-unavailable",
  "events-truncated",
]);
export type ScreenRecordingCaptureGap = typeof ScreenRecordingCaptureGap.Type;

const ScreenRecordingContextWire = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  events: Schema.Array(ScreenRecordingInteractionEvent).check(
    Schema.isMaxLength(SCREEN_RECORDING_MAX_EVENTS),
  ),
  gaps: Schema.Array(ScreenRecordingCaptureGap).check(Schema.isMaxLength(16)),
});

export const ScreenRecordingContext = ScreenRecordingContextWire.check(
  Schema.makeFilter(
    (context: typeof ScreenRecordingContextWire.Type) =>
      JSON.stringify(context).length <= SCREEN_RECORDING_MAX_CONTEXT_SERIALIZED_CHARS ||
      `Screen recording context must not exceed ${SCREEN_RECORDING_MAX_CONTEXT_SERIALIZED_CHARS} serialized characters.`,
  ),
);
export type ScreenRecordingContext = typeof ScreenRecordingContext.Type;

export const ScreenRecordingBounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export type ScreenRecordingBounds = typeof ScreenRecordingBounds.Type;
