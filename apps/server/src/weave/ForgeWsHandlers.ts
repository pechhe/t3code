import type { WsCoreRpcGroup } from "../wsRpcAreas.ts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import * as ForgeWorkItems from "./ForgeWorkItems.ts";
import * as ForgeArcRuns from "./ForgeArcRuns.ts";
import * as ForgeHome from "./ForgeHome.ts";
import * as WeaveSignIn from "./WeaveSignIn.ts";

export const forgeWsHandlers = Effect.gen(function* () {
  const forgeWorkItems = yield* ForgeWorkItems.ForgeWorkItems;
  const forgeArcRuns = yield* ForgeArcRuns.ForgeArcRuns;
  const forgeHome = yield* ForgeHome.ForgeHome;
  const weaveSignIn = yield* WeaveSignIn.WeaveSignIn;
  return {
    [WS_METHODS.buildConnectionRead]: () =>
      Effect.all({ connection: forgeWorkItems.connected, signIn: weaveSignIn.status }).pipe(
        Effect.map(({ connection, signIn }) => ({ ...connection, signIn })),
      ),
    [WS_METHODS.forgeWorkItemRead]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(forgeWorkItems.view(input.threadId)),
      ),
    [WS_METHODS.forgeWorkItemCard]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(forgeWorkItems.card(input)),
      ),
    [WS_METHODS.forgeArcRunSummary]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(forgeArcRuns.summary(input)),
      ),
    [WS_METHODS.forgeArcRunDetail]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(forgeArcRuns.detail(input)),
      ),
    [WS_METHODS.forgeWorkItemMentions]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(forgeWorkItems.mentions(input)),
      ),
    [WS_METHODS.forgeWorkItemLink]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(forgeWorkItems.link(input)),
        Effect.map(({ workItem }) => ({ workItem })),
      ),
    [WS_METHODS.forgeHomeRead]: () => forgeHome.read,
    [WS_METHODS.forgeHomeDecide]: (input) => forgeHome.decide(input),
  } satisfies Partial<RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof WsCoreRpcGroup>>>;
});
