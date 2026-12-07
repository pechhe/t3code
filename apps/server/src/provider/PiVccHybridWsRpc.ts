import { WS_METHODS, WsPiVccHybridRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import * as PiVccHybrid from "./PiVccHybridService.ts";

const ServerWsPiVccHybridRpcGroup = WsPiVccHybridRpcGroup.middleware(RpcInstrumentation);

/** Wires the WebSocket Hybrid VCC RPCs to `PiVccHybridService`. */
export const layerWsPiVccHybridRpc = ServerWsPiVccHybridRpcGroup.toLayer(
  Effect.gen(function* () {
    const vccHybrid = yield* PiVccHybrid.PiVccHybridService;
    return ServerWsPiVccHybridRpcGroup.of({
      [WS_METHODS.piVccHybridGet]: (input) => vccHybrid.get(input),
      [WS_METHODS.piVccHybridUpdate]: (input) => vccHybrid.update(input),
    });
  }),
);
