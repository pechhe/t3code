import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A clone or another Weave can list the same note id with its own lead and text, so notes are keyed
  // by Weave and id. `revision` is bumped on each retarget: a pass stamps only the version it sent.
  // Rows queued before this keep the thread and message ids they may already have used (`legacy_ids`).
  yield* sql`CREATE TABLE build_note_deliveries (
    finding_id TEXT NOT NULL,
    spec_label TEXT NOT NULL,
    note TEXT NOT NULL,
    lead_harness TEXT,
    lead_session_ref TEXT,
    state TEXT NOT NULL,
    detail TEXT,
    reported_at TEXT,
    created_at TEXT NOT NULL,
    weave_origin TEXT NOT NULL,
    note_kind TEXT NOT NULL DEFAULT 'send_back',
    spec_project TEXT,
    spec_number INTEGER,
    claimed INTEGER NOT NULL DEFAULT 0,
    delivered_thread_id TEXT,
    decision_label TEXT,
    item_id TEXT,
    item_title TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    legacy_ids INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (weave_origin, finding_id)
  )`;
  // The rowid carries over: notes queued in one pass go in the order Weave listed them.
  yield* sql`INSERT INTO build_note_deliveries
    (rowid, finding_id, spec_label, note, lead_harness, lead_session_ref, state, detail, reported_at,
      created_at, weave_origin, note_kind, spec_project, spec_number, claimed, delivered_thread_id,
      decision_label, legacy_ids)
    SELECT rowid, finding_id, spec_label, note, lead_harness, lead_session_ref, state, detail,
      reported_at, created_at, weave_origin, note_kind, spec_project, spec_number, claimed,
      delivered_thread_id, decision_label, 1
    FROM build_send_back_deliveries`;
  yield* sql`DROP TABLE build_send_back_deliveries`;
  yield* sql`ALTER TABLE build_note_deliveries RENAME TO build_send_back_deliveries`;
  // A note is looked up by its id alone, then matched to its Weave at any of that Weave's addresses.
  yield* sql`CREATE INDEX build_send_back_deliveries_finding_idx
    ON build_send_back_deliveries (finding_id)`;
});
