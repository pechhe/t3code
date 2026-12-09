import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 118's index evaluated json_array_length on every row, so one corrupt payload failed writes.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_parked_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_parked_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND json_valid(payload_json)
      AND json_array_length(payload_json, '$.parkedWaits') > 0
  `;
});
