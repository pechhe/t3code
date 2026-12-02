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

  it("rejects malformed client request ids without normalizing valid keys", () => {
    const validKey = "metadata-\ud83d\ude80-1";
    assert.equal(
      decodeUpdate({ action: "regenerate_title", clientRequestId: validKey }).clientRequestId,
      validKey,
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\ud800" }),
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\udc00" }),
    );
  });
});
