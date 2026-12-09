import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScheduledTaskUpsertInput, ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

describe("championId", () => {
  const upsert = {
    title: "T",
    prompt: "P",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: "project:1",
    workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  const decode = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);

  it("tells omitted from null from set on a save", () => {
    expect("championId" in decode(upsert)).toBe(false);
    expect(decode({ ...upsert, championId: null }).championId).toBeNull();
    expect(decode({ ...upsert, championId: "quality" }).championId).toBe("quality");
    expect(() => decode({ ...upsert, championId: " " })).toThrow();
  });
});
