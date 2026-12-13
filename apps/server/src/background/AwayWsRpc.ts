import { WS_METHODS, WsAwayRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";

const ServerWsAwayRpcGroup = WsAwayRpcGroup.middleware(RpcInstrumentation);

export const layerWsAwayRpc = ServerWsAwayRpcGroup.toLayer(
  Effect.succeed(
    ServerWsAwayRpcGroup.of({
      [WS_METHODS.serverSetAway]: () => Effect.succeed({ away: false }),
    }),
  ),
);
