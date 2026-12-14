import type { WsCoreRpcGroup } from "../wsRpcAreas.ts";
import { SecretRequestError, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import * as SavedSecrets from "./SavedSecrets.ts";
import type * as SecretRequests from "./SecretRequests.ts";

export const makeSavedSecretsWsHandlers = Effect.fnUntraced(function* (
  secretRequests: SecretRequests.SecretRequests["Service"],
  storageAwareSecrets: boolean | undefined,
) {
  const savedSecrets = yield* SavedSecrets.SavedSecrets;
  return {
    [WS_METHODS.secretsList]: (input) => savedSecrets.list(input),
    [WS_METHODS.secretsSave]: (input) => savedSecrets.save(input),
    [WS_METHODS.secretsReveal]: (input) => savedSecrets.reveal(input.id),
    [WS_METHODS.secretsDelete]: (input) => savedSecrets.remove(input.id),
    [WS_METHODS.secretsListTemporary]: () => secretRequests.listTemporary,
    [WS_METHODS.secretsRemoveTemporary]: (input) => secretRequests.removeTemporary(input.id),
    [WS_METHODS.secretsAnswerSavedRequest]: (input) =>
      storageAwareSecrets === true
        ? secretRequests.answerSaved(input)
        : Effect.fail(new SecretRequestError({ reason: "storage_unsupported" })),
  } satisfies Partial<RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof WsCoreRpcGroup>>>;
});
