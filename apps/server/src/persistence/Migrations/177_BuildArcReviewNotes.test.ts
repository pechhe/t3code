import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

it.effect("keys queued notes by Weave and id, keeping each one's order and its old ids", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 176 });
    for (const [id, at] of [
      ["note-b", "2026-10-20T12:00:00.000Z"],
      ["note-a", "2026-10-20T12:00:00.000Z"],
    ])
      yield* sql`INSERT INTO build_send_back_deliveries
        (finding_id, spec_label, note, state, created_at, weave_origin, claimed, delivered_thread_id)
        VALUES (${id}, 'YS-260', 'Use the current route', 'pending', ${at},
          'https://weave.example.test', 1, ${`build-note:${id}`})`;
    yield* runMigrations({ toMigrationInclusive: 177 });
    assert.deepStrictEqual(
      yield* sql`SELECT finding_id, delivered_thread_id, revision, legacy_ids
        FROM build_send_back_deliveries ORDER BY created_at, rowid`,
      [
        {
          finding_id: "note-b",
          delivered_thread_id: "build-note:note-b",
          revision: 0,
          legacy_ids: 1,
        },
        {
          finding_id: "note-a",
          delivered_thread_id: "build-note:note-a",
          revision: 0,
          legacy_ids: 1,
        },
      ],
    );
    // Another Weave's note with the same id is a row of its own, and queues with new ids.
    yield* sql`INSERT INTO build_send_back_deliveries
      (finding_id, spec_label, note, state, created_at, weave_origin)
      VALUES ('note-a', 'YS-260', 'Another Weave', 'pending', '2026-10-21T12:00:00.000Z',
        'https://other-weave.example.test')`;
    assert.deepStrictEqual(
      yield* sql`SELECT weave_origin, legacy_ids FROM build_send_back_deliveries
        WHERE finding_id = 'note-a' ORDER BY rowid`,
      [
        { weave_origin: "https://weave.example.test", legacy_ids: 1 },
        { weave_origin: "https://other-weave.example.test", legacy_ids: 0 },
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("finds a note by its id alone through an index, not a scan of the outbox", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    // The note's lookup and the cancel of a claim another environment took over, as ForgeHome runs them.
    for (const plan of [
      yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN SELECT * FROM build_send_back_deliveries
        WHERE finding_id = ${"note-a"}`,
      yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN SELECT weave_origin
        FROM build_send_back_deliveries
        WHERE finding_id = ${"note-a"} AND claimed = 1 AND state = 'pending'
          AND reported_at IS NULL`,
    ])
      assert.deepStrictEqual(
        plan.map((step) => step.detail),
        [
          "SEARCH build_send_back_deliveries USING INDEX build_send_back_deliveries_finding_idx (finding_id=?)",
        ],
      );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
