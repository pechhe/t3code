import { expect, it } from "@effect/vitest";
import {
  CLIENT_GUARDED_RPC_SCOPES,
  WS_METHODS,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSourceControlWriteScope,
  AuthSettingsWriteScope,
  RpcScopeAuthorization,
  WsRpcGroup,
  WsAccountRoutingRpcGroup,
  WsAwayRpcGroup,
  WsChampionsRpcGroup,
  WsPiAccountsRpcGroup,
  WsPiVccHybridRpcGroup,
  WsThreadUsageRpcGroup,
  WsWeaveRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RpcTest } from "effect/rpc";
import { requiredScopeForRpcMethod, layer } from "./auth/RpcAuthorization.ts";
import * as areas from "./wsRpcAreas.ts";

it("serves each authorised method in exactly one handler area with its client guard", () => {
  const registered = new Set<string>();
  for (const group of [
    ...Object.values(areas),
    WsAccountRoutingRpcGroup,
    WsAwayRpcGroup,
    WsChampionsRpcGroup,
    WsPiAccountsRpcGroup,
    WsPiVccHybridRpcGroup,
    WsThreadUsageRpcGroup,
    WsWeaveRpcGroup,
  ]) {
    for (const [tag, rpc] of group.requests) {
      expect(registered.has(tag), tag).toBe(false);
      registered.add(tag);
      expect(WsRpcGroup.requests.get(tag), tag).toBe(rpc);
      expect(rpc.middlewares.has(RpcScopeAuthorization), tag).toBe(true);
    }
  }
  expect(registered).toEqual(new Set(WsRpcGroup.requests.keys()));
  for (const [tag, scope] of Object.entries(CLIENT_GUARDED_RPC_SCOPES)) {
    expect(requiredScopeForRpcMethod(tag), tag).toBe(scope);
  }
});

it.effect(
  "a reader cannot clear account blocks, redirect a SlipJay runner or reveal a saved secret",
  () =>
    Effect.gen(function* () {
      const { accountRoutingClear, vcsSlipJaySetRunner, secretsReveal } = WS_METHODS;
      const selected = WsAccountRoutingRpcGroup.merge(areas.WsCoreRpcGroup);
      const tags = [accountRoutingClear, vcsSlipJaySetRunner, secretsReveal] as const;
      const group = selected.omit(
        ...Array.from(selected.requests.values(), (rpc) => rpc._tag).filter(
          (tag): tag is Exclude<typeof tag, (typeof tags)[number]> =>
            !(tags as readonly string[]).includes(tag),
        ),
      );
      const refused = () => Effect.die("unauthorised handler ran");
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({
              [accountRoutingClear]: refused,
              [vcsSlipJaySetRunner]: refused,
              [secretsReveal]: refused,
            }),
            layer([AuthOrchestrationReadScope]),
          ),
        ),
      );
      expect(yield* Effect.flip(client[accountRoutingClear]({ account: "test" }))).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
      expect(yield* Effect.flip(client[vcsSlipJaySetRunner]({ location: null }))).toMatchObject({
        requiredPermission: AuthSourceControlWriteScope,
      });
      expect(yield* Effect.flip(client[secretsReveal]({ id: "test" }))).toMatchObject({
        requiredPermission: AuthSettingsWriteScope,
      });
    }),
);
