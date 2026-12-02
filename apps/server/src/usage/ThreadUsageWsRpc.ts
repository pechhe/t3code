import { WS_METHODS, WsThreadUsageRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";

const ServerWsThreadUsageRpcGroup = WsThreadUsageRpcGroup.middleware(RpcInstrumentation);

/** The black-hole popover's thread usage (fork/differences.md `thread-usage-stats`). */
export const layerWsThreadUsageRpc = ServerWsThreadUsageRpcGroup.toLayer(
  Effect.gen(function* () {
    const service = yield* ThreadUsageService.ThreadUsageService;
    return ServerWsThreadUsageRpcGroup.of({
      [WS_METHODS.threadGetUsageStats]: ({ threadId, includeQuotas }) =>
        service.readThreadUsage(threadId, { includeQuotas: includeQuotas === true }),
    });
  }),
).pipe(Layer.provide(ThreadUsageService.layer));
