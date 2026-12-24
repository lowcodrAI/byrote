/**
 * Raise it with any change to SCHEMA, ADDED_COLUMNS or IMMUTABILITY. A database already at this version is not
 * migrated on open, so a change made without raising it never reaches one.
 */
export const SCHEMA_VERSION = 5;

// JSON is stored as text and time as epoch milliseconds so both dialects share one schema.
export const SCHEMA = [
  // One row for the whole database: the schema belongs to no tenant.
  `CREATE TABLE IF NOT EXISTS br_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS br_traces (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE TABLE IF NOT EXISTS br_workflows (
    tenant_id TEXT NOT NULL, name TEXT NOT NULL, active_version INTEGER, exposed INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, name))`,
  `CREATE TABLE IF NOT EXISTS br_versions (
    tenant_id TEXT NOT NULL, workflow TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL, source TEXT NOT NULL,
    js TEXT NOT NULL, envelope TEXT NOT NULL, trace_id TEXT, parent_version INTEGER, generated_by TEXT NOT NULL, created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, workflow, version))`,
  `CREATE TABLE IF NOT EXISTS br_verifications (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, workflow TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL,
    status TEXT NOT NULL, report TEXT NOT NULL, created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE TABLE IF NOT EXISTS br_approvals (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, workflow TEXT NOT NULL, version INTEGER NOT NULL,
    run_id TEXT, seq INTEGER, sig TEXT NOT NULL, title TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL,
    decided_by TEXT, note TEXT, response TEXT, created_at BIGINT NOT NULL, decided_at BIGINT,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE TABLE IF NOT EXISTS br_runs (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, workflow TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
    trigger_kind TEXT NOT NULL, dedupe_key TEXT, input TEXT NOT NULL, output TEXT, error TEXT, script_now BIGINT NOT NULL,
    created_at BIGINT NOT NULL, started_at BIGINT, ended_at BIGINT, active_ms BIGINT NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until BIGINT, process_ms BIGINT,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS br_runs_dedupe ON br_runs (tenant_id, workflow, dedupe_key)`,
  `CREATE INDEX IF NOT EXISTS br_runs_status ON br_runs (tenant_id, status, created_at)`,
  `CREATE TABLE IF NOT EXISTS br_steps (
    tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, sig TEXT NOT NULL,
    effect TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL, output TEXT, error TEXT, approval_id TEXT,
    started_at BIGINT NOT NULL, ended_at BIGINT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION DEFAULT 0,
    PRIMARY KEY (tenant_id, run_id, seq))`,
  // A workflow's recordings: every version is compiled from them and replays each one.
  `CREATE TABLE IF NOT EXISTS br_workflow_traces (
    tenant_id TEXT NOT NULL, workflow TEXT NOT NULL, trace_id TEXT NOT NULL, added_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, workflow, trace_id))`,
  // Each tool call an agent makes inside one step, journaled like a step: a restarted agent never redoes a finished write.
  `CREATE TABLE IF NOT EXISTS br_agent_calls (
    tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, seq INTEGER NOT NULL, n INTEGER NOT NULL, tool TEXT NOT NULL, sig TEXT NOT NULL,
    effect TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL, output TEXT, error TEXT, started_at BIGINT NOT NULL, ended_at BIGINT,
    PRIMARY KEY (tenant_id, run_id, seq, n))`,
  `CREATE TABLE IF NOT EXISTS br_investigations (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, workflow TEXT NOT NULL, step TEXT NOT NULL, error_code TEXT NOT NULL,
    status TEXT NOT NULL, occurrences INTEGER NOT NULL, first_run_id TEXT NOT NULL, last_run_id TEXT NOT NULL, last_version INTEGER NOT NULL,
    message TEXT NOT NULL, proposed_version INTEGER, first_seen BIGINT NOT NULL, last_seen BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS br_investigations_open ON br_investigations (tenant_id, workflow, step, error_code)
    WHERE status IN ('open', 'proposed')`,
  // A platform's tenants and their settings. The row '*', which no tenant id can match, holds the platform's own.
  `CREATE TABLE IF NOT EXISTS br_tenants (
    tenant_id TEXT NOT NULL, config TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id))`,
  `CREATE TABLE IF NOT EXISTS br_recordings (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE TABLE IF NOT EXISTS br_jobs (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, request TEXT NOT NULL, result TEXT, error TEXT,
    created_at BIGINT NOT NULL, ended_at BIGINT,
    PRIMARY KEY (tenant_id, id))`,
  `CREATE TABLE IF NOT EXISTS br_outbox (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at BIGINT NOT NULL, delivered_at BIGINT, created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id))`,
  // SQLite only: a tenant being erased, the one time its versions may be deleted.
  `CREATE TABLE IF NOT EXISTS br_erasing (tenant_id TEXT NOT NULL, PRIMARY KEY (tenant_id))`,
  `CREATE INDEX IF NOT EXISTS br_outbox_due ON br_outbox (tenant_id, delivered_at, next_at)`,
  `CREATE TABLE IF NOT EXISTS br_trigger_seen (
    tenant_id TEXT NOT NULL, workflow TEXT NOT NULL, item_key TEXT NOT NULL, seen_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, workflow, item_key))`,
];

/** Columns added after a table was first created. Each is added once, if a database lacks it. */
export const ADDED_COLUMNS: { table: string; column: string; type: string }[] = [
  { table: "br_runs", column: "process_ms", type: "BIGINT" },
  { table: "br_runs", column: "actor", type: "TEXT" },
  { table: "br_runs", column: "fallback", type: "TEXT" },
  { table: "br_versions", column: "trace_ids", type: "TEXT" },
  // The idempotency key a write left with, so a retry after a crash carries that one, whatever happened since.
  { table: "br_steps", column: "sent_key", type: "TEXT" },
  { table: "br_agent_calls", column: "sent_key", type: "TEXT" },
  // The question a person answered about this call.
  { table: "br_agent_calls", column: "approval_id", type: "TEXT" },
];

/**
 * Postgres only. Row-level security with no policy: roles other than the owner, such as Supabase's anon and
 * authenticated, see no row of any br_* table. byrote connects as the owner, which the policies do not bind.
 */
export const ROW_SECURITY = SCHEMA.flatMap((statement) => {
  const table = /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(statement)?.[1];
  return table ? [`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`] : [];
});

// A version can be created and read. The database itself refuses the rest.
export const IMMUTABILITY = {
  sqlite: [
    `CREATE TRIGGER IF NOT EXISTS br_versions_no_update BEFORE UPDATE ON br_versions BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END`,
    `DROP TRIGGER IF EXISTS br_versions_no_delete`,
    `CREATE TRIGGER br_versions_no_delete BEFORE DELETE ON br_versions
      WHEN NOT EXISTS (SELECT 1 FROM br_erasing WHERE tenant_id = OLD.tenant_id)
      BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END`,
  ],
  postgres: [
    `CREATE OR REPLACE FUNCTION br_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF TG_OP = 'DELETE' AND current_setting('byrote.erase_tenant', true) = OLD.tenant_id THEN RETURN OLD; END IF;
      RAISE EXCEPTION 'workflow versions are immutable'; END $$`,
    `CREATE OR REPLACE TRIGGER br_versions_frozen BEFORE UPDATE OR DELETE ON br_versions FOR EACH ROW EXECUTE FUNCTION br_versions_immutable()`,
  ],
};
