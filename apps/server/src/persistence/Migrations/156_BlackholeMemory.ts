import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Released migration retained for existing databases; the server-side Blackhole feature was
 * removed, so `blackhole_memory_records` remains unused.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS blackhole_memory_records (
      thread_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      anchor_item_id TEXT NOT NULL,
      custom_type TEXT NOT NULL,
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, seq)
    )
  `;
});
