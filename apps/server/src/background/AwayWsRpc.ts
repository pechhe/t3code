import { WS_METHODS, WsAwayRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import * as UnattendedReactor from "../orchestration-v2/UnattendedReactor.ts";

const ServerWsAwayRpcGroup = WsAwayRpcGroup.middleware(RpcInstrumentation);

export const layerWsAwayRpc = ServerWsAwayRpcGroup.toLayer(
  Effect.gen(function* () {
    const reactor = yield* UnattendedReactor.UnattendedReactor;
    return ServerWsAwayRpcGroup.of({
      [WS_METHODS.serverSetAway]: ({ away }) =>
        reactor.setAway(away).pipe(Effect.map((settings) => ({ away: settings.away }))),
    });
  }),
);
