import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { PG } from "./helpers.js";

// Replicas start together after a deploy. Each launches DBOS, which sets up its own system schema: on an
// empty database they used to race on it and one would exit with "tuple concurrently updated".
const engine = join(import.meta.dirname, "../dist/engine/dbos.js");
const CHILD = `
const { dbosEngine } = await import(process.argv[1]);
const engine = dbosEngine({ databaseUrl: process.argv[2], tenant: "t" + process.pid });
try {
  await engine.launch(async () => "completed");
  await engine.close();
  process.exit(0);
} catch (error) {
  process.stderr.write(String(error && error.message));
  process.exit(1);
}`;

const databases: string[] = [];
async function emptyDatabase(): Promise<string> {
  const name = `br_launch_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: PG });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  databases.push(name);
  const url = new URL(PG!);
  url.pathname = `/${name}`;
  return url.toString();
}
afterAll(async () => {
  if (!PG) return;
  const admin = new pg.Client({ connectionString: PG });
  await admin.connect();
  for (const name of databases) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

function launch(url: string): Promise<{ code: number; error: string }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD, engine, url], { stdio: ["ignore", "ignore", "pipe"] });
  let error = "";
  child.stderr.on("data", (chunk) => (error += chunk));
  return new Promise((resolve) => child.once("exit", (code) => resolve({ code: code ?? 1, error })));
}

it.skipIf(!PG)("several processes launching DBOS at once on an empty database all start", async () => {
  const ROUNDS = Number(process.env.BYROTE_LAUNCH_ROUNDS ?? 6);
  for (let round = 0; round < ROUNDS; round++) {
    const url = await emptyDatabase();
    const results = await Promise.all(Array.from({ length: 5 }, () => launch(url)));
    expect(results.filter((result) => result.code !== 0).map((result) => result.error), `round ${round + 1}`).toEqual([]);
  }
}, 240_000);
