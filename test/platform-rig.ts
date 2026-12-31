import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import pg from "pg";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, expect } from "vitest";
import { newId } from "../src/canonical.js";
import { buildModule, toolTypes } from "../src/compile/bundle.js";
import { pinTools } from "../src/compile/compile.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import { Platform } from "../src/platform/platform.js";
import { createPlatformServer } from "../src/platform/server.js";
import type { Json } from "../src/types.js";
import { PG, stubProvider } from "./helpers.js";
import { CONTACTS_TO_SHEET, SimPlatform } from "./sim-platform.js";

/**
 * A server owns its database: the callback it stores is the platform's. Test files run side by side, so each
 * process gets its own Postgres schema. BYROTE_TEST_PG_SCHEMA names one instead (bench/supabase-rls.sh uses public).
 */
let schema: Promise<string> | null = null;
function schemaUrl(): Promise<string> {
  schema ??= (async () => {
    const name = process.env.BYROTE_TEST_PG_SCHEMA ?? `br_platform_${randomBytes(4).toString("hex")}`;
    if (name !== "public") {
      const admin = new pg.Client({ connectionString: PG });
      await admin.connect();
      await admin.query(`CREATE SCHEMA IF NOT EXISTS ${name}`);
      await admin.end();
    }
    return `${PG}${PG!.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${name}`)}`;
  })();
  return schema;
}

export const KEY = "test-api-key-0123456789";
export const SECRET = "test-callback-secret-0123";

export interface Rig {
  sim: SimPlatform;
  root: string;
  database: string;
  platform: Platform;
  server: Server;
  api(method: string, path: string, body?: Json, key?: string): Promise<{ status: number; body: any }>;
  until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, ms?: number): Promise<T>;
}

let rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs) {
    expect(rig.sim.violations, "envelopes that do not match protocol/v1/schemas").toEqual([]);
    await new Promise((resolve) => rig.server.close(resolve));
    await rig.platform.close();
    await rig.sim.close();
  }
  rigs = [];
});

export const unique = () => Math.random().toString(36).slice(2, 8);

export async function rig(database: "sqlite" | "postgres", options: { approverKey?: string; concurrency?: { perTenant: number; total: number }; jobs?: { perTenant: number; total: number; waiting: number }; sendLeaseMs?: number; recordings?: { count: number; bytes: number } } = {}): Promise<Rig> {
  const sim = new SimPlatform([SECRET]);
  const url = await sim.listen();
  const root = mkdtempSync(join(tmpdir(), "byrote-platform-"));
  const file = database === "postgres" ? await schemaUrl() : join(root, ".byrote", "platform.db");
  const platform = await Platform.open({
    database: file, root,
    callback: { url, secrets: [SECRET] }, provider: stubProvider([]),
    ...(options.concurrency ? { concurrency: options.concurrency } : {}), ...(options.jobs ? { jobs: options.jobs } : {}),
    ...(options.recordings ? { recordings: options.recordings } : {}),
  });
  const server = createPlatformServer(platform, { apiKey: KEY, ...(options.approverKey ? { approverKey: options.approverKey } : {}), ...(options.sendLeaseMs ? { sendLeaseMs: options.sendLeaseMs } : {}) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const made: Rig = {
    sim, root, database: file, platform, server,
    async api(method, path, body, key = KEY) {
      const response = await fetch(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
    async until(read, done, what, ms = 20_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = await read();
        if (done(value)) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
  rigs.push(made);
  return made;
}

/** A tenant with an active workflow: recorded through the API, built from the recording, verified and approved. */
export async function onboard(r: Rig, tenant: string, workflow = "contacts-to-sheet", source = CONTACTS_TO_SHEET, settings: Json = {}, rows?: string[]): Promise<void> {
  expect((await r.api("PUT", `/v1/tenants/${tenant}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, ...(settings as object) })).status).toBe(200);
  const recording = await r.api("POST", `/v1/tenants/${tenant}/recordings`, { name: workflow, task: "Copy every contact's name to the sheet", actor: "u_ada" });
  expect(recording.status).toBe(201);
  const id = recording.body.id as string;
  const contacts = r.sim.tenant(tenant).contacts;
  const calls: Json[] = [
    { tool: "crm.contacts", args: {}, output: { contacts } },
    ...(rows ?? contacts.map((contact) => contact.name)).map((name, index) => ({ tool: "sheet.append", args: { name }, output: { row: index + 1 } })),
  ];
  for (const call of calls) expect((await r.api("POST", `/v1/tenants/${tenant}/recordings/${id}/calls`, call)).status).toBe(201);
  const stopped = await r.api("POST", `/v1/tenants/${tenant}/recordings/${id}/stop`, { result: "done" });
  expect(stopped.status).toBe(200);

  const project = await r.platform.tenant(tenant);
  const trace = await project.trace(stopped.body.trace_id);
  const permissions = pinTools(trace);
  const built = buildModule(source, toolTypes(permissions));
  if (!built.module) throw new Error(built.problems.join("\n"));
  await project.store.createVersion({
    workflow, source, js: built.module.js, traceId: trace.id, parentVersion: null, generatedBy: "test",
    envelope: { name: workflow, trigger: { type: "manual" }, inputSchema: built.module.inputSchema, permissions, policy: [], limits: DEFAULT_LIMITS },
  });

  const job = await r.api("POST", `/v1/tenants/${tenant}/workflows/${workflow}/versions/1/verify`, {});
  expect(job.status).toBe(202);
  const done = await r.until(() => r.api("GET", `/v1/tenants/${tenant}/jobs/${job.body.job_id}`), (j) => j.body.status !== "running", "verification");
  const report = await project.store.latestVerification(workflow, 1);
  const failed = report?.checks.filter((check) => check.status === "fail").map((check) => `${check.id}: ${check.detail ?? ""}`);
  expect(done.body, JSON.stringify(failed)).toMatchObject({ status: "succeeded", result: { verification: "passed" } });
  const approval = await r.api("GET", `/v1/tenants/${tenant}/approvals/${done.body.result.approval_id}`);
  expect(approval.body).toMatchObject({ kind: "version", status: "pending", verification: { status: "passed" }, diff: null });
  const decided = await r.api("POST", `/v1/tenants/${tenant}/approvals/${approval.body.id}/decide`, { approved: true, by: "Ada" });
  expect(decided.body).toMatchObject({ status: "approved" });
}

const CONTACTS_CODE = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name });
  return { rows: contacts.length };
}
`;

/** A tenant with one held code-first draft of a workflow called contacts-code, and how to send it and wait for a job. */
export async function heldDraft(r: Rig, tenant: string) {
  expect((await r.api("PUT", `/v1/tenants/${tenant}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
  r.sim.answer = (envelope) => (envelope.tenant === tenant && envelope.purpose === "agent" && !envelope.tools
    ? { content: JSON.stringify({ source: CONTACTS_CODE, done: true }), model: "sim-model", usage: { input_tokens: 200, output_tokens: 80 }, cost_usd: 0.001 }
    : undefined);
  const started = await r.api("POST", `/v1/tenants/${tenant}/code-first`, { name: "contacts-code", task: "Copy every contact's name to the sheet" });
  const job = (id: string, key?: string) => r.until(() => r.api("GET", `/v1/tenants/${tenant}/jobs/${id}`, undefined, key), (found) => found.body.status !== "running", "the job");
  const id = (await job(started.body.job_id)).body.result.id as string;
  return { id, job, send: (body: Json, key?: string) => r.api("POST", `/v1/tenants/${tenant}/code-first/${id}/send`, body, key) };
}

export async function runToEnd(r: Rig, tenant: string, body: Json = {}): Promise<any> {
  const started = await r.api("POST", `/v1/tenants/${tenant}/workflows/contacts-to-sheet/runs`, body);
  expect(started.status).toBe(201);
  return (await r.until(() => r.api("GET", `/v1/tenants/${tenant}/runs/${started.body.id}`), (run) => ["completed", "failed", "waiting"].includes(run.body.status), "the run")).body;
}


/** Code-first jobs of `tenant` stop at the model's first turn until `release`: a job that keeps its slot, with no load. */
export async function stall(r: Rig, tenant: string) {
  expect((await r.api("PUT", `/v1/tenants/${tenant}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  const answer = r.sim.answer;
  r.sim.answer = async (envelope) => {
    const stalls = JSON.stringify(envelope).includes("STALL");
    if (envelope.tenant !== tenant || (!stalls && envelope.purpose !== "compile")) return answer(envelope);
    if (stalls) {
      asked++;
      await held;
    }
    // Ends the job: what it would have made is not what these tests are about.
    return { content: "not json", model: "sim-model", usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const start = () => r.api("POST", `/v1/tenants/${tenant}/code-first`, { name: "stalled", task: "STALL", max_tries: 1 });
  const job = async (started: { body: { job_id: string } }) => (await r.api("GET", `/v1/tenants/${tenant}/jobs/${started.body.job_id}`)).body;
  return { start, job, release, asked: () => asked };
}

/** One more held draft like `like`, without asking the model again. */
export async function sameDraft(r: Rig, tenant: string, like: string) {
  const { store } = await r.platform.tenant(tenant);
  const id = newId("cfd");
  await store.holdDraft(id, (await store.getDraft(like))!.draft);
  return { id, send: (body: Json) => r.api("POST", `/v1/tenants/${tenant}/code-first/${id}/send`, body) };
}

/** A send, of one more draft like `like`, that stops at its first write until `release`. It keeps one of the tenant's send slots, and then writes two rows. */
export async function stallSend(r: Rig, tenant: string, like: string) {
  const { id, send } = await sameDraft(r, tenant, like);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let writing = 0;
  r.sim.intercept = async (call) => {
    if (call.tenant !== tenant || call.tool !== "sheet.append") return undefined;
    writing++;
    await held;
    return undefined;
  };
  const sending = await send({ by: "Grace" });
  await r.until(async () => writing, (n) => n === 1, "the send to reach its first write");
  return { id, sending, release };
}
