import {
  ForgeWorkItemError,
  retainedWeaveSignInStartInput,
  type WeaveSignInStartInput,
  WS_METHODS,
  WsWeaveRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import * as ForgeWorkItems from "./ForgeWorkItems.ts";
import * as WeaveSignIn from "./WeaveSignIn.ts";

const ServerWsWeaveRpcGroup = WsWeaveRpcGroup.middleware(RpcInstrumentation);

export const layerWsWeaveRpc = ServerWsWeaveRpcGroup.toLayer(
  Effect.gen(function* () {
    const weaveSignIn = yield* WeaveSignIn.WeaveSignIn;
    const forgeWorkItems = yield* ForgeWorkItems.ForgeWorkItems;
    const signInStart = (input: WeaveSignInStartInput) =>
      weaveSignIn
        .begin(input)
        .pipe(
          Effect.mapError(
            (cause) => new ForgeWorkItemError({ reason: cause.reason, message: cause.message }),
          ),
        );
    const disconnect = () =>
      weaveSignIn.disconnect.pipe(
        Effect.mapError(
          (cause) => new ForgeWorkItemError({ reason: "unavailable", message: cause.message }),
        ),
        Effect.andThen(
          Effect.all({ connection: forgeWorkItems.connected, signIn: weaveSignIn.status }),
        ),
        Effect.map(({ connection, signIn }) => ({ ...connection, signIn })),
      );
    return ServerWsWeaveRpcGroup.of({
      [WS_METHODS.weaveSignInStart]: signInStart,
      [WS_METHODS.weaveDisconnect]: disconnect,
      [WS_METHODS.retainedWeaveSignInStart]: (input) =>
        signInStart(retainedWeaveSignInStartInput(input)),
      [WS_METHODS.retainedWeaveDisconnect]: disconnect,
    });
  }),
);
