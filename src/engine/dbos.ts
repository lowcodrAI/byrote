import { randomUUID } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import pg from "pg";
import type { Attempt, DurableEngine } from "./engine.js";

// DBOS is launched once per process and registers workflows once, so every tenant in the process shares it.
// An attempt carries its tenant, and the handler is looked up at call time.
const handlers = new Map<string, Attempt>();
let launched: { url: string; ready: Promise<void> } | null = null;
let users = 0;

const attemptWorkflow = DBOS.registerWorkflow(
  (runId: string, tenant: string) => {
    const attempt = handlers.get(tenant);
    if (!attempt) throw new Error(`tenant ${tenant} is not open in this process`);
    return attempt(runId, (name, fn) => DBOS.runStep(fn, { name }));
  },
  { name: "byrote.attempt" },
);

const silent = { info() {}, debug() {}, warn() {}, error() {} };

function start(databaseUrl: string): Promise<void> {
  if (launched) {
    if (launched.url !== databaseUrl) throw new Error("one process runs DBOS on one database");
    return launched.ready;
  }
  DBOS.setConfig({
    name: "byrote",
    systemDatabaseUrl: databaseUrl,
    logger: silent,
    applicationVersion: "byrote-1",
    // Unique per process. DBOS re-runs whatever a same-named executor left pending, and with a shared
    // name every new process would grab the attempts of its live neighbours. byrote finds orphans
    // by their expired lease instead, which works across processes and hosts.
    executorID: `byrote-${randomUUID()}`,
  });
  const ready = serializedLaunch(databaseUrl);
  launched = { url: databaseUrl, ready };
  ready.catch(() => (launched = null));
  return ready;
}

// Replicas start together after a deploy, and DBOS.launch sets up DBOS's own system schema without a lock of its
// own: on an empty database the second process fails on "tuple concurrently updated" or a duplicate migration row.
const LAUNCH_LOCK = 727275;
const RACES = new Set(["XX000", "40P01", "23505"]);

async function serializedLaunch(databaseUrl: string): Promise<void> {
  const lock = new pg.Client({ connectionString: databaseUrl });
  await lock.connect();
  try {
    // Session-level, on a connection of its own, held only while DBOS launches. Waiters poll rather than block:
    // DBOS builds indexes CONCURRENTLY, which waits for every open statement, a blocked lock request included.
    while (!(await lock.query("SELECT pg_try_advisory_lock($1) AS held", [LAUNCH_LOCK])).rows[0].held) {
      await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 100));
    }
    try {
      await DBOS.launch();
    } catch (error) {
      if (!RACES.has(sqlState(error))) throw error;
      await DBOS.shutdown().catch(() => undefined);
      await DBOS.launch();
    }
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1)", [LAUNCH_LOCK]).catch(() => undefined);
    await lock.end().catch(() => undefined);
  }
}

function sqlState(error: unknown): string {
  for (let cause = error as { code?: unknown; cause?: unknown; message?: unknown } | undefined, depth = 0; cause && depth < 5; cause = cause.cause as typeof cause, depth++) {
    if (typeof cause.code === "string" && /^[0-9A-Z]{5}$/.test(cause.code)) return cause.code;
  }
  const message = String((error as Error | undefined)?.message ?? "");
  if (/tuple concurrently updated/.test(message)) return "XX000";
  if (/deadlock detected/.test(message)) return "40P01";
  if (/duplicate key value/.test(message)) return "23505";
  return "";
}

/** DBOS Transact on Postgres: each attempt is a DBOS workflow, each call a DBOS step. One per tenant, sharing one DBOS. */
export function dbosEngine(options: { databaseUrl: string; tenant: string }): DurableEngine {
  const running = new Set<Promise<unknown>>();
  let open = false;
  return {
    name: "dbos",
    async launch(handler) {
      if (handlers.has(options.tenant)) throw new Error(`tenant ${options.tenant} already has an engine in this process`);
      handlers.set(options.tenant, handler);
      users++;
      open = true;
      try {
        await start(options.databaseUrl);
      } catch (error) {
        handlers.delete(options.tenant);
        users--;
        open = false;
        throw error;
      }
    },
    async dispatch(runId, key) {
      const handle = await DBOS.startWorkflow(attemptWorkflow, { workflowID: `${options.tenant}:${runId}:${key}` })(runId, options.tenant);
      const result = handle.getResult().catch(() => undefined);
      running.add(result);
      void result.then(() => running.delete(result));
    },
    async prune(before) {
      await deleteOwn(options.tenant, { endTime: new Date(before).toISOString() });
    },
    async erase() {
      await deleteOwn(options.tenant, {});
    },
    async close() {
      await Promise.all(running);
      if (!open) return;
      open = false;
      handlers.delete(options.tenant);
      if (--users === 0 && launched) {
        launched = null;
        await DBOS.shutdown();
      }
    },
  };
}

/**
 * Deletes this tenant's DBOS workflows, and no one else's. DBOS matches `workflow_id_prefix` with an unescaped LIKE,
 * where `_` stands for any character: tenant `a_b` would also list `aXb`'s. So every id is checked here, and the ones
 * that only look alike are stepped over.
 */
async function deleteOwn(tenant: string, filter: { endTime?: string }): Promise<void> {
  const prefix = `${tenant}:`;
  let others = 0;
  for (;;) {
    const page = await DBOS.listWorkflows({ ...filter, workflow_id_prefix: prefix, limit: 500, offset: others, loadInput: false, loadOutput: false });
    if (page.length === 0) return;
    const own = page.map((item) => item.workflowID).filter((id) => id.startsWith(prefix));
    others += page.length - own.length;
    if (own.length) await DBOS.deleteWorkflows(own);
  }
}
