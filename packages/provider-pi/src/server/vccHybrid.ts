// @effect-diagnostics nodeBuiltinImport:off
/**
 * Reads and updates `vccHybrid` in Pi's `settings.json` under the shared settings lock
 * (fork/differences.md `pi-vcc-hybrid-settings`). Preserves every unrelated setting and
 * low-level `vccHybrid` tuning key.
 */
import {
  PI_VCC_HYBRID_MODEL_PATTERN,
  PI_VCC_HYBRID_THINKING_LEVELS,
  type PiVccHybridThinking,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodePath from "node:path";

import {
  decodeJsonOption,
  piAgentDirectory,
  readText,
  serializeSettings,
  withPiFileLock,
  writeFile,
} from "./compaction.ts";

export { piAgentDirectory };

const T3_LOCK_STALE_MS = 15_000;
const VCC_HYBRID_PACKAGE_PATTERN = /(?:^|[/\\:@])vcc-hybrid(?:$|[@#/\\?])/i;
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(PI_VCC_HYBRID_THINKING_LEVELS);

export interface PiVccHybridSettings {
  readonly installed: boolean;
  readonly model: string | null;
  readonly thinking: PiVccHybridThinking | null;
  readonly recallRerank: boolean;
}

export interface PiVccHybridPatch {
  readonly model?: string | null | undefined;
  readonly thinking?: PiVccHybridThinking | null | undefined;
  readonly recallRerank?: boolean | undefined;
}

export class PiVccHybridFileError extends Schema.TaggedError<PiVccHybridFileError>()(
  "PiVccHybridFileError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function packageEntrySource(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (isRecord(entry) && typeof entry["source"] === "string") return entry["source"];
  return null;
}

function listIncludesVccHybrid(list: unknown): boolean {
  if (!Array.isArray(list)) return false;
  for (const entry of list) {
    const source = packageEntrySource(entry)?.trim();
    if (!source || source.startsWith("-")) continue;
    if (VCC_HYBRID_PACKAGE_PATTERN.test(source)) return true;
  }
  return false;
}

export function isVccHybridInstalled(root: Record<string, unknown>): boolean {
  return listIncludesVccHybrid(root["packages"]) || listIncludesVccHybrid(root["extensions"]);
}

export function decodePiVccHybridSettings(root: unknown): PiVccHybridSettings {
  if (!isRecord(root)) {
    return { installed: false, model: null, thinking: null, recallRerank: true };
  }
  const installed = isVccHybridInstalled(root);
  const raw = isRecord(root["vccHybrid"]) ? root["vccHybrid"] : undefined;
  const rawModel = typeof raw?.["model"] === "string" ? raw["model"].trim() : "";
  const model = PI_VCC_HYBRID_MODEL_PATTERN.test(rawModel) ? rawModel : null;
  const rawThinking = typeof raw?.["thinking"] === "string" ? raw["thinking"] : "";
  const thinking = THINKING_LEVEL_SET.has(rawThinking)
    ? (rawThinking as PiVccHybridThinking)
    : null;
  const recallRerank = raw?.["recallRerank"] !== false;
  return { installed, model, thinking, recallRerank };
}

function applyPiVccHybridPatch(
  root: Record<string, unknown>,
  patch: PiVccHybridPatch,
): Record<string, unknown> {
  const nextRoot: Record<string, unknown> = { ...root };
  const current = isRecord(root["vccHybrid"]) ? { ...root["vccHybrid"] } : {};

  if (patch.model !== undefined) {
    const trimmed = patch.model === null ? "" : patch.model.trim();
    if (trimmed.length === 0) delete current["model"];
    else current["model"] = trimmed;
  }

  if (patch.thinking !== undefined) {
    if (patch.thinking === null) delete current["thinking"];
    else current["thinking"] = patch.thinking;
  }

  if (patch.recallRerank !== undefined) {
    if (patch.recallRerank) delete current["recallRerank"];
    else current["recallRerank"] = false;
  }

  if (Object.keys(current).length === 0) {
    delete nextRoot["vccHybrid"];
  } else {
    nextRoot["vccHybrid"] = current;
  }
  return nextRoot;
}

export const readPiVccHybridSettings = Effect.fn("PiVccHybrid.read")(function* (agentDir: string) {
  const text = yield* readText(NodePath.join(agentDir, "settings.json"));
  if (text === undefined) {
    return decodePiVccHybridSettings(undefined);
  }
  const parsed = decodeJsonOption(text);
  return Option.isSome(parsed)
    ? decodePiVccHybridSettings(parsed.value)
    : decodePiVccHybridSettings(undefined);
});

export const updatePiVccHybridSettings = Effect.fn("PiVccHybrid.update")(function* (
  agentDir: string,
  patch: PiVccHybridPatch,
) {
  if (patch.model !== undefined && patch.model !== null) {
    const trimmed = patch.model.trim();
    if (!PI_VCC_HYBRID_MODEL_PATTERN.test(trimmed)) {
      return yield* new PiVccHybridFileError({
        detail: 'Compaction model must be a "provider/model" identifier.',
      });
    }
  }
  const settingsPath = NodePath.join(agentDir, "settings.json");
  const result = yield* withPiFileLock(
    NodePath.join(agentDir, ".t3-compaction.lock"),
    T3_LOCK_STALE_MS,
    Effect.gen(function* () {
      const text = yield* readText(settingsPath);
      let root: Record<string, unknown> = {};
      if (text !== undefined && text.trim().length > 0) {
        const parsed = decodeJsonOption(text);
        if (Option.isNone(parsed) || !isRecord(parsed.value)) {
          return yield* new PiVccHybridFileError({
            detail: "Pi's settings.json is not a valid JSON object; T3 left it unchanged.",
          });
        }
        root = parsed.value;
      }
      const nextRoot = applyPiVccHybridPatch(root, patch);
      const nextText = serializeSettings(nextRoot);
      if (nextText !== text) {
        const wrote = yield* writeFile(settingsPath, nextText);
        if (!wrote) {
          return yield* new PiVccHybridFileError({
            detail: "T3 could not write Pi's settings.json.",
          });
        }
      }
      return decodePiVccHybridSettings(nextRoot);
    }),
  );
  if (result === undefined) {
    return yield* new PiVccHybridFileError({
      detail: "Pi's settings are busy. Try again.",
    });
  }
  return result;
});
