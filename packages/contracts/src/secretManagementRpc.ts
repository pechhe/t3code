import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  SecretsListInput,
  SecretsListResult,
  SecretsSaveInput,
  SavedSecretMetadata,
  SecretIdInput,
  SecretValue,
  SecretManagementError,
  TemporarySecretMetadata,
} from "./secretManagement.ts";
import { SecretRequestAnswerInput, SecretRequestError } from "./secretRequest.ts";

export const SECRET_MANAGEMENT_WS_METHODS = {
  secretsAnswerSavedRequest: "secrets.answerSavedRequest",
  secretsList: "secrets.list",
  secretsSave: "secrets.save",
  secretsReveal: "secrets.reveal",
  secretsDelete: "secrets.delete",
  secretsListTemporary: "secrets.listTemporary",
  secretsRemoveTemporary: "secrets.removeTemporary",
} as const;

const secretManagementError = Schema.Union([SecretManagementError, EnvironmentAuthorizationError]);
const WsSecretsListRpc = Rpc.make(SECRET_MANAGEMENT_WS_METHODS.secretsList, {
  payload: SecretsListInput,
  success: SecretsListResult,
  error: secretManagementError,
});
const WsSecretsSaveRpc = Rpc.make(SECRET_MANAGEMENT_WS_METHODS.secretsSave, {
  payload: SecretsSaveInput,
  success: SavedSecretMetadata,
  error: secretManagementError,
});
const WsSecretsRevealRpc = Rpc.make(SECRET_MANAGEMENT_WS_METHODS.secretsReveal, {
  payload: SecretIdInput,
  success: SecretValue,
  error: secretManagementError,
});
const WsSecretsDeleteRpc = Rpc.make(SECRET_MANAGEMENT_WS_METHODS.secretsDelete, {
  payload: SecretIdInput,
  error: secretManagementError,
});
const WsSecretsListTemporaryRpc = Rpc.make(SECRET_MANAGEMENT_WS_METHODS.secretsListTemporary, {
  payload: Schema.Struct({}),
  success: Schema.Array(TemporarySecretMetadata),
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});
const WsSecretsRemoveTemporaryRpc = Rpc.make(SECRET_MANAGEMENT_WS_METHODS.secretsRemoveTemporary, {
  payload: SecretIdInput,
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});
const WsSecretsAnswerSavedRequestRpc = Rpc.make(
  SECRET_MANAGEMENT_WS_METHODS.secretsAnswerSavedRequest,
  {
    payload: SecretRequestAnswerInput,
    error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
  },
);

export const WsSecretManagementRpcs = RpcGroup.make(
  WsSecretsListRpc,
  WsSecretsSaveRpc,
  WsSecretsRevealRpc,
  WsSecretsDeleteRpc,
  WsSecretsListTemporaryRpc,
  WsSecretsRemoveTemporaryRpc,
  WsSecretsAnswerSavedRequestRpc,
);
