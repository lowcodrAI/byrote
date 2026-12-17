export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** The whole database surface: one SQL dialect subset, `$1` placeholders, two drivers. */
export interface Sql {
  query(sql: string, params?: SqlValue[]): Promise<Row[]>;
  /** Rows affected. Used for compare-and-set updates. */
  exec(sql: string, params?: SqlValue[]): Promise<number>;
}

export interface Db extends Sql {
  readonly dialect: "sqlite" | "postgres";
  readonly url: string;
  tx<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const DEADLOCK = "40P01";

export async function openDb(url: string): Promise<Db> {
  const db = /^postgres(ql)?:\/\//.test(url)
    ? await (await import("./postgres.js")).openPostgres(url)
    : await (await import("./sqlite.js")).openSqlite(url.replace(/^sqlite:/, ""));
  try {
    await migrate(db).catch((error: unknown) => {
      // Postgres rolled the migration back to break the cycle; the worker it collided with has moved on.
      if ((error as { code?: string }).code === DEADLOCK) return migrate(db);
      throw error;
    });
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
  return db;
}

/**
 * Schema changes take table locks, and workers sharing the database hold locks of their own mid-transaction: the two
 * can deadlock. So a start on a current database only reads, and only a start that finds it behind changes it.
 */
async function migrate(db: Db): Promise<void> {
  const { ADDED_COLUMNS, IMMUTABILITY, ROW_SECURITY, SCHEMA, SCHEMA_VERSION } = await import("./schema.js");
  if ((await schemaVersion(db, db.dialect)) >= SCHEMA_VERSION) return;
  await db.tx(async (sql) => {
    // Several processes may find it behind at once: one migrates, the others wait here, then find it current.
    if (db.dialect === "postgres") await sql.query("SELECT pg_advisory_xact_lock(727274)");
    if ((await schemaVersion(sql, db.dialect)) >= SCHEMA_VERSION) return;
    for (const statement of [...SCHEMA, ...IMMUTABILITY[db.dialect]]) await sql.exec(statement);
    for (const { table, column, type } of ADDED_COLUMNS) {
      if (db.dialect === "postgres") await sql.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
      else if (!(await sql.query(`SELECT name FROM pragma_table_info('${table}') WHERE name = $1`, [column])).length) await sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    if (db.dialect === "postgres") for (const statement of ROW_SECURITY) await sql.exec(statement);
    await sql.exec("INSERT INTO br_schema (id, version) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET version = excluded.version", [SCHEMA_VERSION]);
  });
}

/** 0 for an empty database, or one made before the version was recorded. Takes no lock that a writer could wait on. */
async function schemaVersion(sql: Sql, dialect: Db["dialect"]): Promise<number> {
  const found = dialect === "postgres"
    ? await sql.query("SELECT 1 AS found WHERE to_regclass('br_schema') IS NOT NULL")
    : await sql.query("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'br_schema'");
  if (!found.length) return 0;
  const [row] = await sql.query("SELECT version FROM br_schema WHERE id = 1");
  return row ? Number(row.version) : 0;
}
