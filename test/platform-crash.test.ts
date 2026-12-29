import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DATABASES } from "./helpers.js";
import { heldDraft, KEY, onboard, rig, sameDraft, SECRET, unique } from "./platform-rig.js";

const BIN = join(import.meta.dirname, "..", "bin", "byrote.js");
let children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  children = [];
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** `byrote server` in its own process, from the environment alone. */
async function serve(root: string, database: string, callback: string, extra: Record<string, string> = {}): Promise<{ child: ChildProcess; base: string }> {
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "server", "--port", String(port)], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, BYROTE_API_KEY: KEY, BYROTE_DATABASE_URL: database, BYROTE_CALLBACK_URL: callback, BYROTE_CALLBACK_SECRETS: SECRET, NO_COLOR: "1", ...extra },
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  const deadline = Date.now() + 20_000;
  while (!output.includes("byrote server on")) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`byrote server did not start: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { child, base: `http://127.0.0.1:${port}` };
}

describe.each(DATABASES)("kill -9 of a server with two tenants, on %s", (database) => {
  it("recovers both tenants' runs, and repeats no finished write", async () => {
    const r = await rig(database);
    const tenants = [`acme-${unique()}`, `globex-${unique()}`];
    for (const t of tenants) await onboard(r, t);
    const callback = (await r.platform.callback())!.url;
    // From here, only the server processes touch the database.
    await new Promise((resolve) => r.server.close(resolve));
    await r.platform.close();
    r.platform = { close: async () => undefined } as never;
    r.server = { close: (done: () => void) => done() } as never;

    const stalled = new Set<string>();
    r.sim.intercept = (call) => {
      if (call.tool !== "sheet.append" || r.sim.tenant(call.tenant).rows.length !== 1) return undefined;
      stalled.add(call.tenant);
      return new Promise<never>(() => undefined);
    };
    const first = await serve(r.root, r.database, callback);
    const api = (base: string, method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
      method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (response) => ({ status: response.status, body: (await response.json()) as any }));

    const runs: Record<string, string> = {};
    for (const t of tenants) {
      const started = await api(first.base, "POST", `/v1/tenants/${t}/workflows/contacts-to-sheet/runs`, { actor: "u_ada" });
      expect(started.status).toBe(201);
      runs[t] = started.body.id;
    }
    await r.until(async () => stalled.size, (size) => size === 2, "both runs to reach their second write");
    first.child.kill("SIGKILL");
    await new Promise((resolve) => first.child.once("exit", resolve));
    r.sim.intercept = () => undefined;

    const second = await serve(r.root, r.database, callback);
    for (const t of tenants) {
      const run = await r.until(() => api(second.base, "GET", `/v1/tenants/${t}/runs/${runs[t]}`), (found) => found.body.status === "completed", `${t}'s run after the restart`, 45_000);
      expect(run.body).toMatchObject({ output: { rows: 2 }, attempts: 2, actor: "u_ada" });
      expect(r.sim.tenant(t).rows).toEqual([{ name: `Ada of ${t}` }, { name: `Grace of ${t}` }]);
      const appends = r.sim.calls.filter((call) => call.tenant === t && call.tool === "sheet.append");
      // The first write was journaled as done and not sent again; the stalled one was retried with its own key.
      expect(appends.map((call) => call.args)).toEqual([{ name: `Ada of ${t}` }, { name: `Grace of ${t}` }, { name: `Grace of ${t}` }]);
      expect(appends[1]!.key).toBe(appends[2]!.key);
    }
  }, 90_000);

  it("fails a code-first draft whose sender died between two writes, says which went out, and sends nothing again", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
    const source = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name });
  await tools.sheet.append({ name: "total " + contacts.length });
  return { rows: contacts.length + 1 };
}
`;
    r.sim.answer = (envelope) => (envelope.purpose === "agent" && !envelope.tools
      ? { content: JSON.stringify({ source, done: true }), model: "sim-model", usage: { input_tokens: 1, output_tokens: 1 } }
      : undefined);
    const started = await r.api("POST", `/v1/tenants/${t}/code-first`, { name: "contacts-code", task: "Copy every contact, then a total" });
    const drafted = (await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${started.body.job_id}`), (j) => j.body.status !== "running", "the draft")).body;
    expect(drafted.result.held_writes).toHaveLength(3);
    const id = drafted.result.id as string;
    const callback = (await r.platform.callback())!.url;
    await new Promise((resolve) => r.server.close(resolve));
    await r.platform.close();
    r.platform = { close: async () => undefined } as never;
    r.server = { close: (done: () => void) => done() } as never;

    let stalled = false;
    r.sim.intercept = (call) => {
      if (call.tenant !== t || call.tool !== "sheet.append" || r.sim.tenant(t).rows.length !== 1) return undefined;
      stalled = true;
      return new Promise<never>(() => undefined);
    };
    const lease = { BYROTE_SEND_LEASE_MS: "1000" };
    const first = await serve(r.root, r.database, callback, lease);
    const api = (base: string, method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
      method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (response) => ({ status: response.status, body: (await response.json()) as any }));
    expect((await api(first.base, "POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" })).status).toBe(202);
    await r.until(async () => stalled, (yes) => yes, "the send to reach its second write");
    first.child.kill("SIGKILL");
    await new Promise((resolve) => first.child.once("exit", resolve));
    r.sim.intercept = () => undefined;

    const second = await serve(r.root, r.database, callback, lease);
    const failed = await r.until(() => api(second.base, "GET", `/v1/tenants/${t}/code-first/${id}`), (found) => found.body.status === "failed", "the dead send to be failed");
    expect(failed.body.outcome).toMatchObject({
      by: "Ada",
      sent: [{ tool: "sheet.append", args: { name: `Ada of ${t}` } }],
      failed: [],
      unknown: [{ tool: "sheet.append", args: { name: `Grace of ${t}` } }],
      not_sent: [{ tool: "sheet.append", args: { name: "total 2" } }],
    });
    expect(failed.body.journal.map((entry: { status: string }) => entry.status)).toEqual(["done", "intent"]);
    expect((await api(second.base, "POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" })).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(r.sim.tenant(t).rows).toEqual([{ name: `Ada of ${t}` }]);
    expect(r.sim.calls.filter((call) => call.tenant === t && call.tool === "sheet.append")).toHaveLength(2);
  }, 90_000);

  it("holds a draft again whose send still waited, and sends it when it is confirmed again", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { id } = await heldDraft(r, t);
    const { id: first } = await sameDraft(r, t, id);
    const callback = (await r.platform.callback())!.url;
    await new Promise((resolve) => r.server.close(resolve));
    await r.platform.close();
    r.platform = { close: async () => undefined } as never;
    r.server = { close: (done: () => void) => done() } as never;

    let writing = false;
    r.sim.intercept = (call) => {
      if (call.tool !== "sheet.append") return undefined;
      writing = true;
      return new Promise<never>(() => undefined);
    };
    const env = { BYROTE_SEND_LEASE_MS: "3000", BYROTE_JOBS_PER_TENANT: "1" };
    const died = await serve(r.root, r.database, callback, env);
    const api = (base: string, method: string, path: string, body?: unknown) => fetch(`${base}/v1/tenants/${t}${path}`, {
      method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (response) => ({ status: response.status, body: (await response.json()) as any }));
    expect((await api(died.base, "POST", `/code-first/${first}/send`, { by: "Ada" })).status).toBe(202);
    await r.until(async () => writing, (yes) => yes, "the first send to reach its write");
    expect((await api(died.base, "POST", `/code-first/${id}/send`, { by: "Ada" })).body).toMatchObject({ waiting: true });
    died.child.kill("SIGKILL");
    await new Promise((resolve) => died.child.once("exit", resolve));
    r.sim.intercept = () => undefined;

    const second = await serve(r.root, r.database, callback, env);
    const draft = async (which: string) => (await api(second.base, "GET", `/code-first/${which}`)).body;
    expect(await draft(id)).toMatchObject({ status: "sending" });
    // Nothing reads the draft once the lease is over: the send itself finds out that its last sender is gone.
    await new Promise((resolve) => setTimeout(resolve, 3_200));
    const again = await api(second.base, "POST", `/code-first/${id}/send`, { by: "Ada" });
    expect(again.status).toBe(202);
    expect(await draft(first)).toMatchObject({ status: "failed", journal: [{ n: 0, status: "intent" }] });
    await r.until(() => api(second.base, "GET", `/jobs/${again.body.job_id}`), (job) => job.body.status === "succeeded", "the send");
    expect(r.sim.tenant(t).rows).toEqual([{ name: `Ada of ${t}` }, { name: `Grace of ${t}` }]);
  }, 90_000);
});
