import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { movePiSettingsProvider } from "./accounts.ts";
import {
  decodePiVccHybridSettings,
  isVccHybridInstalled,
  readPiVccHybridSettings,
  updatePiVccHybridSettings,
} from "./vccHybrid.ts";

const withTempAgentDir = <A, E>(
  use: (dir: string, fs: FileSystem.FileSystem) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    return yield* use(dir, fs);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Pi Hybrid VCC settings", () => {
  it("detects vcc-hybrid across package and extension forms and ignores disabled entries", () => {
    expect(isVccHybridInstalled({ packages: ["/home/u/.agents/pi/vcc-hybrid"] })).toBe(true);
    expect(isVccHybridInstalled({ packages: ["git:github.com/choam2426/vcc-hybrid"] })).toBe(true);
    expect(isVccHybridInstalled({ packages: [{ source: "npm:vcc-hybrid@1.2.3" }] })).toBe(true);
    expect(isVccHybridInstalled({ extensions: ["/opt/vcc-hybrid/extension/index.ts"] })).toBe(true);
    expect(isVccHybridInstalled({ extensions: ["-vcc-hybrid"] })).toBe(false);
    expect(isVccHybridInstalled({ packages: ["npm:pi-other"] })).toBe(false);
  });

  it("decodes missing or invalid vccHybrid fields to safe defaults", () => {
    expect(
      decodePiVccHybridSettings({
        packages: ["/home/u/.agents/pi/vcc-hybrid"],
        vccHybrid: {
          model: "not-a-slash-slug",
          thinking: "turbo",
        },
      }),
    ).toEqual({
      installed: true,
      model: null,
      thinking: null,
      recallRerank: true,
    });
  });

  it.effect("reads and updates vccHybrid while preserving unrelated settings and tuning keys", () =>
    withTempAgentDir((dir, fs) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(
          `${dir}/settings.json`,
          JSON.stringify(
            {
              defaultModel: "claude-sonnet-5-5",
              packages: ["/home/u/.agents/pi/vcc-hybrid"],
              vccHybrid: {
                model: "openai-codex/gpt-6-luna",
                thinking: "low",
                budgetTokens: 2400,
                toolResultMaxChars: 8000,
              },
            },
            null,
            2,
          ),
        );

        const initial = yield* readPiVccHybridSettings(dir);
        expect(initial).toEqual({
          installed: true,
          model: "openai-codex/gpt-6-luna",
          thinking: "low",
          recallRerank: true,
        });

        const updated = yield* updatePiVccHybridSettings(dir, {
          model: "openrouter/anthropic/claude-haiku-4.5",
          thinking: "medium",
          recallRerank: false,
        });
        expect(updated).toEqual({
          installed: true,
          model: "openrouter/anthropic/claude-haiku-4.5",
          thinking: "medium",
          recallRerank: false,
        });

        const saved = JSON.parse(yield* fs.readFileString(`${dir}/settings.json`));
        expect(saved).toEqual({
          defaultModel: "claude-sonnet-5-5",
          packages: ["/home/u/.agents/pi/vcc-hybrid"],
          vccHybrid: {
            model: "openrouter/anthropic/claude-haiku-4.5",
            thinking: "medium",
            recallRerank: false,
            budgetTokens: 2400,
            toolResultMaxChars: 8000,
          },
        });
        expect(yield* fs.exists(`${dir}/.t3-compaction.lock`)).toBe(false);
      }),
    ),
  );

  it.effect("clears keys back to defaults and removes an empty vccHybrid object", () =>
    withTempAgentDir((dir, fs) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(
          `${dir}/settings.json`,
          JSON.stringify({
            packages: ["/home/u/.agents/pi/vcc-hybrid"],
            vccHybrid: {
              model: "openai-codex/gpt-6-luna",
              thinking: "low",
              recallRerank: false,
            },
          }),
        );

        const cleared = yield* updatePiVccHybridSettings(dir, {
          model: null,
          thinking: null,
          recallRerank: true,
        });
        expect(cleared).toEqual({
          installed: true,
          model: null,
          thinking: null,
          recallRerank: true,
        });

        const saved = JSON.parse(yield* fs.readFileString(`${dir}/settings.json`));
        expect(saved).toEqual({
          packages: ["/home/u/.agents/pi/vcc-hybrid"],
        });
      }),
    ),
  );

  it.effect("refuses malformed model slugs and leaves corrupted settings.json untouched", () =>
    withTempAgentDir((dir, fs) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(`${dir}/settings.json`, "{not valid json");
        const corruptError = yield* Effect.flip(
          updatePiVccHybridSettings(dir, { recallRerank: false }),
        );
        expect(corruptError._tag).toBe("PiVccHybridFileError");
        expect(yield* fs.readFileString(`${dir}/settings.json`)).toBe("{not valid json");

        const invalidModel = yield* Effect.flip(
          updatePiVccHybridSettings(dir, { model: "missing-slash" }),
        );
        expect(invalidModel._tag).toBe("PiVccHybridFileError");
      }),
    ),
  );

  it.live("fails with a busy error and leaves settings.json untouched when the lock is held", () =>
    withTempAgentDir((dir, fs) =>
      Effect.gen(function* () {
        const initial = JSON.stringify({
          packages: ["/home/u/.agents/pi/vcc-hybrid"],
          vccHybrid: { model: "openai-codex/gpt-6-luna", thinking: "low" },
        });
        yield* fs.writeFileString(`${dir}/settings.json`, initial);
        yield* fs.makeDirectory(`${dir}/.t3-compaction.lock`);

        const error = yield* Effect.flip(updatePiVccHybridSettings(dir, { thinking: "high" }));

        expect(error._tag).toBe("PiVccHybridFileError");
        expect(error.detail).toContain("busy");
        expect(yield* fs.readFileString(`${dir}/settings.json`)).toBe(initial);
        expect(yield* fs.exists(`${dir}/.t3-compaction.lock`)).toBe(true);
      }),
    ),
  );

  it.effect("rewrites vccHybrid.model when a Pi provider ID is moved", () =>
    withTempAgentDir((dir, fs) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(
          `${dir}/settings.json`,
          JSON.stringify({
            packages: ["/home/u/.agents/pi/vcc-hybrid"],
            vccHybrid: {
              model: "antigravity/gemini-4-neon",
              thinking: "low",
            },
          }),
        );

        const moved = yield* movePiSettingsProvider(dir, "antigravity", "antigravity-hfpetch");
        expect(moved).toBe(true);
        const state = yield* readPiVccHybridSettings(dir);
        expect(state.model).toBe("antigravity-hfpetch/gemini-4-neon");
        expect(state.thinking).toBe("low");
      }),
    ),
  );
});
