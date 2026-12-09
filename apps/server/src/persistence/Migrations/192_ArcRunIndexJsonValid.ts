import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 113's index evaluated json_extract on every row, so one corrupt payload failed writes.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_arc_run_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_arc_run_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.arcRun') IS NOT NULL
  `;
});
