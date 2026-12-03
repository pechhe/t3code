import * as Schema from "effect/Schema";

/** What plays when a thread finishes and Thread notifications include sound; `classic` is upstream's recording. */
export const DoneSound = Schema.Literals(["chime", "confirm", "kalimba", "classic"]);
export type DoneSound = typeof DoneSound.Type;

/** What plays when a thread needs approval or input, fails or stalls; `classic` is upstream's recording. */
export const NeedsYouSound = Schema.Literals(["knock", "nudge", "pop", "classic"]);
export type NeedsYouSound = typeof NeedsYouSound.Type;
