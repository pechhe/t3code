import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS, WsApplicationRpcGroup } from "@t3tools/contracts";
import { RpcGroup } from "effect/rpc";

// Keep upstream's prefix partition. Peel off areas with their own handler layers
// within each half so additions fall into exactly one registration by default.
type ServerWsRpc = RpcGroup.Rpcs<typeof WsApplicationRpcGroup>;
const SPLIT_WS_RPC_PREFIXES = [
  "server",
  "pullRequests",
  "issues",
  "issueTrackers",
  "provider",
  "orchestration",
] as const;
type SplitWsRpc = Extract<
  ServerWsRpc,
  { readonly _tag: `${(typeof SPLIT_WS_RPC_PREFIXES)[number]}.${string}` }
>;
const isSplitWsRpc = (rpc: ServerWsRpc): rpc is SplitWsRpc =>
  SPLIT_WS_RPC_PREFIXES.some((prefix) => rpc._tag.startsWith(`${prefix}.`));
const isOtherWsRpc = (rpc: ServerWsRpc): rpc is Exclude<ServerWsRpc, SplitWsRpc> =>
  !isSplitWsRpc(rpc);
const serverWsRpcs = Array.from(WsApplicationRpcGroup.requests.values());
const split = serverWsRpcs.filter(isSplitWsRpc);
const other = serverWsRpcs.filter(isOtherWsRpc);

function area<R extends ServerWsRpc, const Prefix extends string>(
  rpcs: readonly R[],
  ...prefixes: readonly Prefix[]
) {
  return RpcGroup.make(
    ...rpcs.filter((rpc): rpc is Extract<R, { readonly _tag: `${Prefix}.${string}` }> =>
      prefixes.some((prefix) => rpc._tag.startsWith(`${prefix}.`)),
    ),
  );
}
function methods<R extends ServerWsRpc, const Tag extends R["_tag"]>(
  rpcs: readonly R[],
  ...tags: readonly Tag[]
) {
  return RpcGroup.make(
    ...rpcs.filter((rpc): rpc is Extract<R, { readonly _tag: Tag }> =>
      tags.some((tag) => rpc._tag === tag),
    ),
  );
}

export const WsPullRequestRpcGroup = area(split, "pullRequests");
export const WsIssuesRpcGroup = area(split, "issues", "issueTrackers");
export const WsThreadControlRpcGroup = methods(split, ORCHESTRATION_V2_WS_METHODS.forceStopThread);
export const WsThreadStructureRpcGroup = methods(
  split,
  ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
  ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
);
export const WsServerOperationsRpcGroup = RpcGroup.make(...split).omit(
  ...Array.from(
    WsPullRequestRpcGroup.merge(WsIssuesRpcGroup)
      .merge(WsThreadStructureRpcGroup)
      .merge(WsThreadControlRpcGroup)
      .requests.values(),
    (rpc) => rpc._tag,
  ),
);

export const WsWorkflowRpcGroup = area(other, "workflows");
export const WsPeersRpcGroup = area(other, "peers", "peerLinks", "threadHandoff");
export const WsGuestShareRpcGroup = area(other, "guestShare");
export const WsMcpAppsRpcGroup = area(other, "mcpApps");
export const WsVcsRpcGroup = methods(
  other,
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.vcsRefreshBranch,
);
export const WsCoreRpcGroup = RpcGroup.make(...other).omit(
  ...Array.from(
    WsWorkflowRpcGroup.merge(WsPeersRpcGroup)
      .merge(WsGuestShareRpcGroup)
      .merge(WsMcpAppsRpcGroup)
      .merge(WsVcsRpcGroup)
      .requests.values(),
    (rpc) => rpc._tag,
  ),
);
