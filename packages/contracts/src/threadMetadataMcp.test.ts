import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";

const decodeUpdate = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);

describe("ThreadMetadataMcpUpdateInput", () => {
  it("accepts exactly one valid deadline input, on start only", () => {
    const deadlineAt = "2026-12-12T09:00:00+01:00";
    const durationMinutes = 60;
    const decode = (arcRun: object) => decodeUpdate({ action: "arc_run", arcRun }).arcRun;
    assert.equal(decode({ op: "start", label: "Work", deadlineAt })?.deadlineAt, deadlineAt);
    assert.equal(decode({ op: "start", label: "Work", durationMinutes })?.durationMinutes, 60);
    assert.throws(() => decode({ op: "start", label: "Work", deadlineAt, durationMinutes }));
    assert.throws(() => decode({ op: "start", label: "Work", deadlineAt: "tomorrow at nine" }));
    assert.throws(() => decode({ op: "start", label: "Work", deadlineAt: "2026-12-12T09:00:00" }));
    assert.throws(() => decode({ op: "start", label: "Work", durationMinutes: 0 }));
    assert.throws(() => decode({ op: "checkpoint", phase: "Work", deadlineAt }));
    assert.throws(() => decode({ op: "checkpoint", phase: "Work", durationMinutes }));
  });

  it("requires Orchestrate for set_stance and rejects stance for other actions", () => {
    assert.equal(
      decodeUpdate({ action: "set_stance", stance: "orchestrate" }).stance,
      "orchestrate",
    );
    assert.throws(() => decodeUpdate({ action: "set_stance" }));
    assert.throws(() => decodeUpdate({ action: "set_stance", stance: "auto" }));
    assert.throws(() =>
      decodeUpdate({ action: "set_stance", stance: "orchestrate", title: "Title" }),
    );
    assert.throws(() =>
      decodeUpdate({ action: "arc_run", stance: "orchestrate", arcRun: { op: "pause" } }),
    );
    assert.throws(() => decodeUpdate({ action: "rename", stance: "orchestrate", title: "Title" }));
  });
});
