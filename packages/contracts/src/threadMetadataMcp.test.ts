import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";

const decodeUpdate = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);

describe("ThreadMetadataMcpUpdateInput", () => {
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
