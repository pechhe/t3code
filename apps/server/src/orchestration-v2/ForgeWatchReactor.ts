import { CommandId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { threadsWithWaits } from "./parkedWait.ts";
import {
  buildWatchWaitsOnPerson,
  decideBuildWatch,
  sameWaitsOnPerson,
  threadWatchRefusal,
} from "./threadWatch.ts";

const carriesWork = (shell: OrchestrationV2ThreadShell) => {
  if (shell.deletedAt !== null || shell.archivedAt !== null) return false;
  const standing = shell.standing;
  if (standing === undefined) return false;
  switch (standing.state) {
    case "working":
    case "waiting":
    case "stalled":
      return true;
    case "needs_you":
      return standing.reason !== "failed" && standing.reason !== "wait_gave_up";
    default:
      return false;
  }
};

export class ForgeWatchReactor extends Context.Service<
  ForgeWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ForgeWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const build = yield* ForgeWorkItems.ForgeWorkItems;
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const serial = yield* Semaphore.make(1);
  // Rebuild from durable watches every pass, including the first pass after a restart.
  // ForgeWorkItems shares its summary cache across all watchers and client reads.
  const sweep = serial.withPermits(1)(
    Effect.gen(function* () {
      const rows = yield* threadsWithWaits(sql);
      const candidatesByNumber = new Map<number, ReadonlyArray<OrchestrationV2ThreadShell>>();
      const sessionByItem = new Map<string, Option.Option<boolean>>();
      const candidatesOf = Effect.fn("ForgeWatchReactor.candidatesOf")(function* (number: number) {
        const known = candidatesByNumber.get(number);
        if (known !== undefined) return known;
        const found = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND archived_at IS NULL
            AND (json_extract(payload_json, '$.workspaceIssue') = ${number}
              OR json_extract(payload_json, '$.workItem.number') = ${number})
        `.pipe(NodeSqliteClient.readOnly);
        const threadIds = found.map((row) => ThreadId.make(row.thread_id));
        const shells =
          threadIds.length === 0
            ? []
            : (yield* projections.getShellSnapshot({ threadIds })).threads;
        candidatesByNumber.set(number, shells);
        return shells;
      });
      // Whether someone is working the item: none when T3 has no worker and Forge cannot say.
      const claimOf = Effect.fn("ForgeWatchReactor.claimOf")(function* (
        watcherThreadId: ThreadId,
        number: number,
        item: { readonly itemId: string; readonly kind: "spec" | "ticket" | "arc" },
      ) {
        const shells = yield* candidatesOf(number);
        const live = shells.some(
          (shell) =>
            shell.id !== watcherThreadId &&
            !(shell.parkedWaits ?? []).some(
              (wait) =>
                wait.target.kind === "build_item" &&
                wait.target.number === number &&
                wait.target.until === "closed",
            ) &&
            carriesWork(shell),
        );
        if (live) return Option.some(true);
        const cachedSession = sessionByItem.get(item.itemId);
        if (cachedSession !== undefined) return cachedSession;
        const session = yield* build.hasActiveSession(item);
        sessionByItem.set(item.itemId, session);
        return session;
      });
      for (const row of rows) {
        yield* Effect.gen(function* () {
          const thread = yield* projections.getThread(ThreadId.make(row.thread_id));
          if (threadWatchRefusal(thread) !== undefined) return;
          const watches = (thread.parkedWaits ?? []).filter(
            (watch) => watch.target.kind === "build_item",
          );
          if (watches.length === 0) return;
          // A wait never fires on an unreadable item: it records what it saw and gives up.
          const recordLastKnown = Effect.fn("ForgeWatchReactor.recordLastKnown")(function* (
            watchId: string,
            lastKnown: string,
          ) {
            const wait = thread.parkedWaits?.find((candidate) => candidate.id === watchId);
            if (wait === undefined || wait.lastKnown === lastKnown) return;
            yield* engine.dispatch({
              type: "thread.thread-watch.fire",
              commandId: CommandId.make(`server:build-watch-known:${yield* crypto.uuidV4()}`),
              threadId: thread.id,
              watchId,
              lastKnown,
            });
          });
          const passStartedAt = yield* Clock.currentTimeMillis;
          const result = yield* build.mentions({
            threadId: thread.id,
            numbers: watches.flatMap((watch) =>
              watch.target.kind === "build_item" ? [watch.target.number] : [],
            ),
          });
          // `unavailable` means some number could not be resolved; the ones that did still count.
          for (const watch of watches) {
            if (watch.target.kind !== "build_item") continue;
            const number = watch.target.number;
            const cached = result.items.find((item) => item.number === number);
            if (cached === undefined || cached.unavailable || cached.item === null) {
              yield* recordLastKnown(watch.id, `T3 could not read Build #${number} from Weave.`);
              continue;
            }
            const checksClaim =
              watch.target.until === "closed" &&
              cached.item.status === "ready" &&
              cached.item.waits.length === 0;
            const claim = checksClaim
              ? yield* claimOf(thread.id, number, {
                  itemId: cached.itemId,
                  kind: cached.item.kind,
                })
              : undefined;
            const need = buildWatchWaitsOnPerson(
              watch.target,
              cached.item,
              claim === undefined || Option.isNone(claim) ? undefined : { claimed: claim.value },
            );
            // An unknown claim neither raises nor clears `unclaimed`; any other need is stale by now.
            const keepShown = claim !== undefined && Option.isNone(claim);
            const waitsOnPerson = keepShown
              ? watch.waitsOnPerson?.need === "unclaimed"
                ? watch.waitsOnPerson
                : undefined
              : need === undefined
                ? undefined
                : {
                    need,
                    ...(cached.item.ref == null ? {} : { ref: cached.item.ref }),
                    ...(cached.item.title.trim() === "" ? {} : { title: cached.item.title.trim() }),
                  };
            if (!sameWaitsOnPerson(waitsOnPerson, watch.waitsOnPerson)) {
              yield* engine.dispatch({
                type: "thread.thread-watch.waits-on-person",
                commandId: CommandId.make(
                  `server:build-watch-person:${watch.id}:${yield* crypto.uuidV4()}`,
                ),
                threadId: thread.id,
                watchId: watch.id,
                ...(waitsOnPerson === undefined ? {} : { waitsOnPerson }),
              });
            }
            if (decideBuildWatch(watch.target, cached.item) === undefined) {
              const item = cached.item;
              yield* recordLastKnown(
                watch.id,
                `Build ${item.ref ?? `#${number}`} was ${item.status}, with ${item.waits.length} dependency waits.`,
              );
              continue;
            }
            // A cached answer can predate a dependency added outside T3's own connection: wake only
            // on an answer read in this pass.
            const readThisPass =
              cached.readAt !== null && Date.parse(cached.readAt) >= passStartedAt;
            const view = readThisPass
              ? cached
              : (yield* build.mentions(
                  { threadId: thread.id, numbers: [number] },
                  { fresh: true },
                )).items.find((item) => item.number === number);
            if (view === undefined || view.unavailable || view.item === null) continue;
            const condition = decideBuildWatch(watch.target, view.item);
            if (condition === undefined) continue;
            yield* engine.dispatch({
              type: "thread.thread-watch.fire",
              commandId: CommandId.make(`server:build-watch-fire:${yield* crypto.uuidV4()}`),
              threadId: thread.id,
              watchId: watch.id,
              build: {
                number,
                ...(view.item.ref == null ? {} : { ref: view.item.ref }),
                title: view.item.title.trim() || `Forge ${view.item.ref ?? `#${number}`}`,
                url: view.url,
                condition,
              },
            });
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Forge watch check failed", { threadId: row.thread_id, cause }),
          ),
        );
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Forge watch sweep failed", { cause }))),
  );

  return ForgeWatchReactor.of({
    sweep,
    start: Effect.fn("ForgeWatchReactor.start")(() =>
      forkParked(
        sweep.pipe(
          Effect.repeat(Schedule.spaced(`${ForgeWorkItems.BUILD_REREAD_INTERVAL_MS} millis`)),
          Effect.asVoid,
        ),
      ).pipe(Effect.asVoid),
    ),
  });
});

export const layer = Layer.effect(ForgeWatchReactor, make);
