import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { collectUint8StreamText } from "./collectStreamText.ts";

const encoder = new TextEncoder();

describe("collectUint8StreamText", () => {
  it.effect("keeps the tail when asked, so a final error survives long progress output", () =>
    Effect.gen(function* () {
      const result = yield* collectUint8StreamText({
        stream: Stream.make(
          encoder.encode("progress "),
          encoder.encode("more progress "),
          encoder.encode("final cause"),
        ),
        maxBytes: 15,
        truncatedMarker: "…",
        keep: "tail",
      });

      assert.deepStrictEqual(result, {
        text: "…ess final cause",
        bytes: 15,
        truncated: true,
        invalidUtf8: false,
      });
    }),
  );

  it.effect("truncates by bytes and appends an optional marker once", () =>
    Effect.gen(function* () {
      const result = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("abcdef"), encoder.encode("ghij")),
        maxBytes: 5,
        truncatedMarker: "[truncated]",
      });

      assert.deepStrictEqual(result, {
        text: "abcde[truncated]",
        bytes: 5,
        truncated: true,
        invalidUtf8: false,
      });
    }),
  );
});
