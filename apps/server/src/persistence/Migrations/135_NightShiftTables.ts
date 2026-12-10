import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_runs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      started_at TEXT NOT NULL,
      wake_at TEXT NOT NULL,
      ended_at TEXT,
      report_md TEXT NOT NULL DEFAULT ''
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nightshift_runs_started_at
    ON nightshift_runs (started_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_tasks (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES nightshift_runs(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      kind TEXT NOT NULL,
      brief TEXT NOT NULL,
      why TEXT NOT NULL DEFAULT '',
      project_id TEXT,
      thread_id TEXT,
      worktree_path TEXT,
      branch TEXT,
      phase TEXT NOT NULL,
      status_message TEXT,
      current_provider_instance_id TEXT,
      current_model TEXT,
      handoff_count INTEGER NOT NULL DEFAULT 0,
      files_changed INTEGER NOT NULL DEFAULT 0,
      insertions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      spec_md TEXT,
      done_md TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nightshift_tasks_run_id
    ON nightshift_tasks (run_id, created_at ASC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_pins (
      id TEXT PRIMARY KEY,
      prompt TEXT NOT NULL,
      project_id TEXT,
      kind TEXT NOT NULL DEFAULT 'build',
      priority INTEGER NOT NULL DEFAULT 0,
      skip_grill INTEGER NOT NULL DEFAULT 0,
      consumed_run_id TEXT,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nightshift_pins_pending
    ON nightshift_pins (consumed_run_id, priority DESC, created_at ASC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_dismissed_ideas (
      fingerprint TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      dismissed_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES nightshift_runs(id) ON DELETE CASCADE,
      task_id TEXT,
      ts TEXT NOT NULL,
      kind TEXT NOT NULL,
      provider_instance_id TEXT,
      message TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nightshift_events_run_id
    ON nightshift_events (run_id, id ASC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nightshift_history (
      fingerprint TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      brief TEXT NOT NULL DEFAULT '',
      run_id TEXT NOT NULL,
      completed_at TEXT NOT NULL
    )
  `;
});
