import {
  type SecretRef,
  type ThreadId,
  SecretRequestError,
  type SecretRequestAnswerInput,
  type OrchestrationV2TurnItem,
  TemporarySecretMetadata,
} from "@t3tools/contracts";
import type { SecretRequests } from "./SecretRequests.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SavedSecrets from "./SavedSecrets.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
export const SECRET_REF_PREFIX = "secret-ref:";
export const storeName = (ref: SecretRef) =>
  `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
export const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, savedAt: Schema.Number }),
);
export const encodeStored = Schema.encodeEffect(StoredSecret);
export const decodeStored = Schema.decodeUnknownOption(StoredSecret);

export const makeSecretHandoffs = Effect.fn("SecretRequests.makeSecretHandoffs")(function* (
  refFor: (threadId: ThreadId, turnItemId: string, field?: string) => Effect.Effect<SecretRef>,
  savePasted: SecretRequests["Service"]["savePasted"],
  consumeLock: Semaphore.Semaphore,
  removeLogged: (name: string) => Effect.Effect<boolean>,
) {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const savedSecrets = yield* Effect.serviceOption(SavedSecrets.SavedSecrets);
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");
  const metadataName = (id: string) => `secret-handoff-${id}`;
  const encodeMetadata = Schema.encodeEffect(Schema.fromJsonString(TemporarySecretMetadata));
  const decodeMetadata = Schema.decodeUnknownOption(Schema.fromJsonString(TemporarySecretMetadata));
  const remember = Effect.fn("SecretRequests.remember")(function* (entry: TemporarySecretMetadata) {
    yield* store
      .set(
        metadataName(entry.id),
        new TextEncoder().encode(yield* encodeMetadata(entry).pipe(Effect.orDie)),
      )
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })));
  });

  const saveCard = Effect.fn("SecretRequests.saveCard")(function* (
    item: SecretRequestItem,
    input: SecretRequestAnswerInput,
    allowDurable: boolean,
  ) {
    if (item.storage === "bws" && input.answer.type !== "decline") {
      if (
        !allowDurable ||
        input.answer.type !== "save" ||
        !("secret" in input.answer) ||
        !item.secretKey ||
        !item.secretProjectId
      ) {
        return yield* new SecretRequestError({ reason: "storage_unsupported" });
      }
      if (Option.isNone(savedSecrets))
        return yield* new SecretRequestError({ reason: "vault_failed" });
      yield* savedSecrets.value
        .save({
          projectId: item.secretProjectId,
          ...(item.savedSecretId === undefined ? {} : { id: item.savedSecretId }),
          key: item.secretKey,
          secret: input.answer.secret,
          clientRequestId: `card:${input.threadId}:${item.id}`,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new SecretRequestError({
                reason:
                  error.reason === "uncertain"
                    ? "vault_uncertain"
                    : error.reason === "destination_changed"
                      ? "vault_destination_changed"
                      : "vault_failed",
              }),
          ),
        );
    }
  });
  const rememberAnswer = Effect.fn("SecretRequests.rememberAnswer")(function* (
    item: SecretRequestItem,
    threadId: ThreadId,
    values: ReadonlyArray<readonly [string | undefined, string]>,
  ) {
    const expiresAt = (yield* Clock.currentTimeMillis) + SECRET_REF_TTL_MS;
    yield* Effect.forEach(values, ([field]) =>
      Effect.gen(function* () {
        const ref = yield* refFor(threadId, item.id, field);
        yield* remember({
          id: ref.slice(SECRET_REF_PREFIX.length),
          label: item.fields?.find((candidate) => candidate.name === field)?.label ?? item.label,
          threadId: threadId,
          delivery: "secretRef",
          expiresAt,
        });
      }),
    );
  });
  const rememberFile = Effect.fn("SecretRequests.rememberFile")(function* (
    ref: SecretRef,
    threadId: ThreadId,
    label?: string,
  ) {
    yield* remember({
      id: ref.slice(SECRET_REF_PREFIX.length),
      label: label ?? "Secret supplied in this thread",
      threadId: threadId,
      delivery: "file",
      expiresAt: (yield* Clock.currentTimeMillis) + SECRET_REF_TTL_MS,
    });
  });
  const reuseLock = yield* Semaphore.make(1);
  const reuseReceiptSchema = Schema.fromJsonString(
    Schema.Struct({ id: Schema.String, ready: Schema.Boolean }),
  );
  const decodeReuseReceipt = Schema.decodeUnknownOption(reuseReceiptSchema);
  const encodeReuseReceipt = Schema.encodeEffect(reuseReceiptSchema);
  const deliverSaved = Effect.fn("SecretRequests.deliverSaved")(function* (
    input: Parameters<SecretRequests["Service"]["deliverSaved"]>[0],
  ) {
    if (Option.isNone(savedSecrets))
      return yield* new SecretRequestError({ reason: "vault_failed" });
    const readSaved = savedSecrets.value.read(input.id).pipe(
      Effect.mapError(
        (error) =>
          new SecretRequestError({
            reason: error.reason === "protected" ? "vault_protected" : "vault_failed",
          }),
      ),
    );
    if (input.delivery === "file")
      return { file: yield* savePasted({ ...input, value: yield* readSaved }) };
    const ref = yield* refFor(
      input.threadId,
      `reuse\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const receiptName = `secret-reuse-${ref.slice(SECRET_REF_PREFIX.length)}`;
    const persisted = yield* store
      .get(receiptName)
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "read_failed" })));
    let ready = false;
    if (Option.isSome(persisted)) {
      const text = new TextDecoder().decode(persisted.value);
      const receipt =
        text === input.id ? Option.some({ id: input.id, ready: true }) : decodeReuseReceipt(text);
      if (Option.isNone(receipt) || receipt.value.id !== input.id)
        return yield* new SecretRequestError({ reason: "invalid_ref" });
      ready = receipt.value.ready;
    }
    let existing = yield* store
      .get(storeName(ref))
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "read_failed" })));
    if (ready) {
      if (Option.isNone(existing))
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      return { secretRef: ref };
    }
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, [], {})
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "load_failed" })));
    if (Option.isNone(persisted)) {
      const pending = yield* encodeReuseReceipt({ id: input.id, ready: false }).pipe(Effect.orDie);
      yield* store
        .create(receiptName, new TextEncoder().encode(pending))
        .pipe(Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })));
    }
    if (Option.isNone(existing)) {
      const encoded = yield* encodeStored({
        projectId: records.thread.projectId,
        value: yield* readSaved,
        savedAt: yield* Clock.currentTimeMillis,
      }).pipe(Effect.orDie);
      const bytes = new TextEncoder().encode(encoded);
      yield* store
        .create(storeName(ref), bytes)
        .pipe(Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })));
      existing = Option.some(bytes);
    }
    const stored = decodeStored(new TextDecoder().decode(Option.getOrThrow(existing)));
    if (Option.isNone(stored) || stored.value.projectId !== records.thread.projectId)
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    yield* remember({
      id: ref.slice(SECRET_REF_PREFIX.length),
      label: input.label,
      threadId: input.threadId,
      delivery: "secretRef",
      expiresAt: stored.value.savedAt + SECRET_REF_TTL_MS,
    });
    const completed = yield* encodeReuseReceipt({ id: input.id, ready: true }).pipe(Effect.orDie);
    // Only a ready receipt may have published its reference; pending writes can safely recover.
    yield* store
      .set(receiptName, new TextEncoder().encode(completed))
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })));
    return { secretRef: ref };
  }, reuseLock.withPermits(1));

  const listTemporary = Effect.gen(function* () {
    if (store.directory === undefined) return [];
    const ids = new Map<string, { delivery: "secretRef" | "file"; file: string }>();
    for (const name of yield* fileSystem.readDirectory(store.directory)) {
      const match = /^secret-request-([0-9a-f]{32})\.bin$/.exec(name);
      if (match?.[1])
        ids.set(match[1], { delivery: "secretRef", file: path.join(store.directory, name) });
    }
    if (filesDir !== undefined && (yield* fileSystem.exists(filesDir))) {
      for (const name of yield* fileSystem.readDirectory(filesDir)) {
        if (/^[0-9a-f]{32}$/.test(name))
          ids.set(name, { delivery: "file", file: path.join(filesDir, name) });
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const entries: Array<TemporarySecretMetadata> = [];
    for (const [id, source] of ids) {
      const bytes = yield* store.get(metadataName(id));
      const metadata = Option.flatMap(bytes, (data) =>
        decodeMetadata(new TextDecoder().decode(data)),
      );
      const stat = yield* fileSystem.stat(source.file);
      const expiresAt = Option.isSome(metadata)
        ? metadata.value.expiresAt
        : Option.match(stat.mtime, {
            onNone: () => 0,
            onSome: (time) => time.getTime() + SECRET_REF_TTL_MS,
          });
      if (expiresAt > now)
        entries.push({
          ...(Option.isSome(metadata)
            ? metadata.value
            : { id, label: "Unknown request", expiresAt }),
          delivery: source.delivery,
        });
    }
    return entries.sort((a, b) => a.expiresAt - b.expiresAt);
  }).pipe(Effect.mapError(() => new SecretRequestError({ reason: "read_failed" })));
  const removeTemporary = Effect.fn("SecretRequests.removeTemporary")(function* (id: string) {
    if (!/^[0-9a-f]{32}$/.test(id)) return yield* new SecretRequestError({ reason: "invalid_ref" });
    yield* store
      .remove(`secret-request-${id}`)
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "consume_failed" })));
    if (filesDir !== undefined)
      yield* fileSystem
        .remove(path.join(filesDir, id), { force: true })
        .pipe(Effect.mapError(() => new SecretRequestError({ reason: "consume_failed" })));
    yield* store
      .remove(metadataName(id))
      .pipe(Effect.mapError(() => new SecretRequestError({ reason: "consume_failed" })));
  }, consumeLock.withPermits(1));
  const sweepMetadata = Effect.fn("SecretRequests.sweepMetadata")(function* (now: number) {
    if (store.directory === undefined) return;
    for (const file of yield* fileSystem.readDirectory(store.directory)) {
      const match = /^(secret-handoff-([0-9a-f]{32}))\.bin$/.exec(file);
      if (!match?.[1] || !match[2]) continue;
      const bytes = yield* store.get(match[1]);
      const meta = Option.flatMap(bytes, (data) => decodeMetadata(new TextDecoder().decode(data)));
      const refExists = yield* fileSystem.exists(
        path.join(store.directory, `secret-request-${match[2]}.bin`),
      );
      const fileExists =
        filesDir === undefined ? false : yield* fileSystem.exists(path.join(filesDir, match[2]));
      if (Option.isNone(meta) || meta.value.expiresAt <= now || (!refExists && !fileExists))
        yield* removeLogged(match[1]);
    }
  });
  return {
    saveCard,
    rememberAnswer,
    rememberFile,
    metadataName,
    sweepMetadata,
    deliverSaved,
    listTemporary,
    removeTemporary,
  };
});
