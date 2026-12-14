import { expect } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { ServedPeer } from "./PeerLinks.testkit.ts";

export const checkDirectory = Effect.fn("checkDirectory")(function* (
  b: ServedPeer,
  boxProject: ProjectId,
  boxThread: ThreadId,
  outbound: string[],
) {
  const { environmentId: localId } = yield* Ref.get(b.descriptor);
  const metadata = { label: "Laptop", client: { deviceType: "bot" as const } };
  const pairing = yield* b.auth.issuePairingCredential();
  const legacy = yield* b.auth.linkPeer({ ...metadata, code: pairing.credential });
  const full = yield* b.auth.issueMcpClientSession({
    ...metadata,
    access: "full-access",
    peerLink: true,
  });
  for (const [kind, session] of [
    ["legacy", legacy],
    ["full", full],
  ] as const) {
    const client = new Client({ name: "t3-peer", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(b.url + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer " + session.token } },
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => client.close()));
    yield* Effect.promise(() => client.connect(transport as Transport));
    for (const [name, args] of [
      ["t3_thread_list", { projectId: boxProject }],
      ["t3_thread_search", { query: "box" }],
      ["t3_thread_read", { threadId: boxThread }],
    ] as const) {
      for (const environmentId of [undefined, "all", localId, "third"]) {
        outbound.length = 0;
        const result = yield* Effect.promise(() =>
          client.callTool({ name, arguments: { ...args, environmentId } }),
        );
        const label = [kind, name, environmentId ?? "default"].join("/");
        const foreign =
          environmentId === "third" || (name === "t3_thread_read" && environmentId === "all");
        expect.soft([...outbound], label).toEqual([]);
        if (foreign) {
          expect.soft(result.isError, label).toBe(true);
          expect
            .soft(result.content, label)
            .toMatchObject([{ type: "text", text: expect.stringContaining("capability_denied") }]);
        } else {
          expect.soft(result.structuredContent, label).toMatchObject({
            environmentId: localId,
            ...(name === "t3_thread_read"
              ? { thread: { threadId: boxThread } }
              : name === "t3_thread_search"
                ? { environments: [], matches: [{ threadId: boxThread, environmentId: localId }] }
                : { environments: [], threads: [{ threadId: boxThread, environmentId: localId }] }),
          });
        }
      }
    }
  }
});
