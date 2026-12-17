import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { openDb } from "../src/db/db.js";
import { ADDED_COLUMNS, IMMUTABILITY, ROW_SECURITY, SCHEMA, SCHEMA_VERSION } from "../src/db/schema.js";
import { PG, until } from "./helpers.js";

// Each test gets its own Postgres schema, so dropping or locking tables here cannot touch the suites running beside it.
const schemas: string[] = [];
async function freshSchema(): Promise<string> {
  const name = `br_open_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: PG });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${name}`);
  await admin.end();
  schemas.push(name);
  return `${PG}${PG!.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${name}`)}`;
}
afterAll(async () => {
  if (!PG || !schemas.length) return;
  const admin = new pg.Client({ connectionString: PG });
  await admin.connect();
  for (const name of schemas) await admin.query(`DROP SCHEMA ${name} CASCADE`);
  await admin.end();
});

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

const RUN = `INSERT INTO br_runs (tenant_id, id, workflow, version, status, trigger_kind, input, script_now, created_at)
  VALUES ('t', 'run_1', 'w', 1, 'running', 'manual', '{}', 0, 0)`;

/** A session somewhere is waiting for a lock on one of this schema's tables. */
const someoneWaits = async (writer: pg.Client) =>
  (await writer.query(`SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE NOT l.granted AND c.relnamespace = current_schema()::regnamespace`)).rowCount;

/** Another process starting up: it opens the store, as every CLI command and worker does, and exits. */
function startProcess(url: string): Promise<{ code: number | null; stderr: string }> {
  const db = pathToFileURL(join(import.meta.dirname, "../dist/db/db.js")).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `const { openDb } = await import(${JSON.stringify(db)}); await (await openDb(process.env.URL)).close();`], {
    env: { PATH: process.env.PATH, URL: url }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return once(child, "exit").then(([code]) => ({ code: code as number | null, stderr }));
}

it("the schema cannot change without its version", () => {
  // A database at SCHEMA_VERSION is never migrated again, so a change that keeps the version never reaches it.
  const shape = createHash("sha256").update(JSON.stringify([SCHEMA, ADDED_COLUMNS, IMMUTABILITY, ROW_SECURITY])).digest("hex").slice(0, 16);
  expect({ version: SCHEMA_VERSION, shape }, "the schema changed: raise SCHEMA_VERSION, then update the shape here").toEqual({ version: 4, shape: "1fbf1c076b14a260" });
});

it("a SQLite store records its schema version once", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "byrote-version-")), "store.db");
  for (const _ of [1, 2]) {
    const db = await openDb(file);
    expect(await db.query("SELECT id, version FROM br_schema")).toEqual([{ id: 1, version: SCHEMA_VERSION }]);
    await db.close();
  }
});

it.skipIf(!PG)("a store opens without waiting for a run that is writing", async () => {
  const url = await freshSchema();
  await (await openDb(url)).close();
  const writer = await connect(url);
  await writer.query("BEGIN");
  await writer.query(RUN);

  const opening = openDb(url);
  const outcome = await Promise.race([opening.then(() => "opened"), new Promise((resolve) => setTimeout(resolve, 3000, "waited for the writer"))]);
  await writer.query("ROLLBACK");
  await writer.end();
  await (await opening).close();
  expect(outcome).toBe("opened");
});

it.skipIf(!PG)("three processes start while a run is mid-transaction, ten times over, and none deadlocks", async () => {
  const url = await freshSchema();
  await (await openDb(url)).close();
  const writer = await connect(url);
  await writer.query(RUN);

  for (let round = 0; round < 10; round++) {
    // What a worker does: read its run, then write to it, in one transaction.
    await writer.query("BEGIN");
    await writer.query("SELECT status FROM br_runs WHERE tenant_id = 't' AND id = 'run_1'");
    let exited = 0;
    const starting = [1, 2, 3].map(() => startProcess(url).finally(() => exited++));
    // Write only once the newcomers are done or stuck behind this transaction: that is where the deadlock was.
    await until(async () => exited === 3 || (await someoneWaits(writer)), "the processes to start or to wait", 20_000);
    await writer.query("UPDATE br_runs SET attempts = attempts + 1 WHERE tenant_id = 't' AND id = 'run_1'");
    await writer.query("COMMIT");
    for (const { code, stderr } of await Promise.all(starting)) expect({ round, code, stderr }).toEqual({ round, code: 0, stderr: "" });
  }
  await writer.end();
}, 120_000);

it.skipIf(!PG)("four processes migrating an empty database at once leave one version", async () => {
  const url = await freshSchema();
  for (const { code, stderr } of await Promise.all([1, 2, 3, 4].map(() => startProcess(url)))) expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const db = await openDb(url);
  expect(await db.query("SELECT id, version FROM br_schema")).toEqual([{ id: 1, version: SCHEMA_VERSION }]);
  await db.close();
});

it.skipIf(!PG)("a deadlock while migrating is retried, not fatal", async () => {
  const url = await freshSchema();
  const first = await openDb(url);
  // A database from before versions were recorded: the next open migrates it.
  await first.exec("DROP TABLE br_schema");
  await first.close();
  const writer = await connect(url);
  await writer.query(RUN);
  // Postgres fails the session whose deadlock check runs first: make that the migration, so the retry is what gets tested.
  await writer.query("SET deadlock_timeout = '30s'");

  // The cycle seen in CI needs a write to land between two statements of the migration, which no test can time.
  // This one is the same kind of cycle, built from the first lock the migration takes, so it happens every time.
  await writer.query("BEGIN");
  await writer.query("UPDATE br_runs SET attempts = attempts + 1 WHERE tenant_id = 't' AND id = 'run_1'");
  const opening = openDb(url);
  await until(() => someoneWaits(writer), "the migration to wait for this transaction");
  // The migration holds this lock while it waits for the writer: a deadlock. Without a retry, the process would die of it.
  await writer.query("SELECT pg_advisory_xact_lock(727274)");
  await writer.query("COMMIT");
  await writer.end();

  const db = await opening;
  expect(await db.query("SELECT id, version FROM br_schema")).toEqual([{ id: 1, version: SCHEMA_VERSION }]);
  await db.close();
});
