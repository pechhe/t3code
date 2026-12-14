import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { RpcGroup } from "effect/rpc";
import type { WsPeersRpcGroup } from "../wsRpcAreas.ts";
import * as PeerEnvironments from "./PeerEnvironments.ts";

export const peerDirectoryHandlers = Effect.gen(function* () {
  const peers = yield* PeerEnvironments.PeerEnvironments;
  return {
    [WS_METHODS.peersList]: (input) => (input.probe === false ? peers.stored : peers.list),
    [WS_METHODS.peersUpdate]: (input) =>
      (input._tag === "link"
        ? peers.link({ code: input.code, routes: input.routes })
        : peers.unlink({ environmentId: input.environmentId })
      ).pipe(Effect.andThen(peers.list)),
  } satisfies Partial<RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof WsPeersRpcGroup>>>;
});
