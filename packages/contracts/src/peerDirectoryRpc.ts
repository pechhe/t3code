import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  PeerEnvironmentError,
  PeersListInput,
  PeersListResult,
  PeersUpdateInput,
} from "./peers.ts";

export const PEER_DIRECTORY_WS_METHODS = {
  peersList: "peers.list",
  peersUpdate: "peers.update",
} as const;

const WsPeersListRpc = Rpc.make(PEER_DIRECTORY_WS_METHODS.peersList, {
  payload: PeersListInput,
  success: PeersListResult,
  error: Schema.Union([PeerEnvironmentError, EnvironmentAuthorizationError]),
});

/** Answers with the linked environments after the change. */
const WsPeersUpdateRpc = Rpc.make(PEER_DIRECTORY_WS_METHODS.peersUpdate, {
  payload: PeersUpdateInput,
  success: PeersListResult,
  error: Schema.Union([PeerEnvironmentError, EnvironmentAuthorizationError]),
});
export const WsPeerDirectoryRpcs = RpcGroup.make(WsPeersListRpc, WsPeersUpdateRpc);
