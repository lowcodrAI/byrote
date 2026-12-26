import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Seal, Unopened, type SealedRecording } from "../src/platform/seal.js";
import { createPlatformServer } from "../src/platform/server.js";
import { UNSAID } from "../src/record/clean.js";
import { toRecordingFile } from "../src/record/file.js";
import { Store } from "../src/store.js";
import { ZERO_USAGE, type Json, type Trace } from "./api.js";
import { activate, DATABASES, open, runOnce, SOURCE, standardTrace, stubProvider, World, type Bench } from "./helpers.js";
import { heldDraft, KEY, onboard, rig, unique, type Rig } from "./platform-rig.js";

// Built at run time so that no scanner mistakes this file for a leak.
const LIVE = ["sk", "live", "abcdefghijklmnop1234"].join("_");
const PASSWORD = "hunter2-not-real";
const secret = new RegExp(`${LIVE}|${PASSWORD}`);
const rnd = (length: number) => randomBytes(length).toString("base64url").slice(0, length);
/** What made the second pull request that this one replaces stop, or hand the secrets on in an error. */
const HARD: [what: string, held: () => Record<string, Json>][] = [
  ["a secret of 40,000 characters", () => ({ secret: rnd(40_000), password: PASSWORD })],
  ["64 tokens of 4,096 characters", () => ({ password: PASSWORD, sessions: Array.from({ length: 64 }, () => ({ access_token: rnd(4096) })) })],
  ["a text with 64 strings that look like keys", () => ({ password: PASSWORD, note: Array.from({ length: 64 }, () => `sk-${rnd(4000)}`).join(" ") })],
];

async function begin(r: Rig) {
  const t = `acme-${unique()}`;
  const at = `/v1/tenants/${t}/recordings`;
  await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] } });
  const { id } = (await r.api("POST", at, { name: "keys", task: `Copy the key, not ${LIVE}` })).body as { id: string };
  const { store } = await r.platform.tenant(t);
  return {
    t, id, store,
    row: async () => String((await store.db.query("SELECT body FROM br_recordings WHERE tenant_id = $1 AND id = $2", [t, id]))[0]!.body),
    post: (call: Json) => r.api("POST", `${at}/${id}/calls`, call),
    stop: (result = "") => r.api("POST", `${at}/${id}/stop`, { result }),
  };
}

describe.each(DATABASES)("what is stored of a recording holds no secret, on %s", (database) => {
  let bench: Bench | undefined;
  afterEach(async () => { await bench?.project.close(); bench = undefined; });

  it("one a platform sends call by call: unreadable until it ends, then cleaned as a whole", async () => {
    const r = await rig(database);
    const { t, store, row, post, stop } = await begin(r);
    const sent = async (call: Json) => expect((await post(call)).status).toBe(201);
    await sent({ tool: "crm.contacts", args: {}, output: { contacts: [{ name: "Ada Lovelace" }], note: `it is ${PASSWORD}` } });
    await sent({ tool: "crm.contacts", args: {}, output: { contacts: [], password: PASSWORD, api_key: LIVE } });
    await sent({ tool: "sheet.append", args: { name: LIVE }, output: { row: 1 } });
    await sent({ tool: "sheet.append", args: { name: "x" }, error: `401 for ${LIVE}` });
    const open = await row();
    for (const text of [LIVE, PASSWORD, "Ada Lovelace", "crm.contacts", "Copy the key"]) expect(open).not.toContain(text);

    const { trace_id: traceId } = (await stop(`Done with ${LIVE}`)).body as { trace_id: string };
    expect(await row()).not.toMatch(secret);
    expect(await row()).not.toContain("sealed");
    expect(JSON.stringify(await store.db.query("SELECT body FROM br_traces WHERE tenant_id = $1", [t]))).not.toMatch(secret);
    const trace = (await r.api("GET", `/v1/tenants/${t}/traces/${traceId}`)).body;
    const [key, password] = [trace.finalText.slice("Done with ".length), trace.calls[1].output.password];
    expect([key, password]).toEqual([expect.stringMatching(/^\[redacted [AB]\]$/), expect.stringMatching(/^\[redacted [AB]\]$/)]);
    expect(key).not.toBe(password);
    expect(trace).toMatchObject({
      task: `Copy the key, not ${key}`,
      calls: [{ seq: 0, output: { note: `it is ${password}` } }, { seq: 1, output: { api_key: key } }, { seq: 2, args: { name: key } }, { seq: 3, error: `401 for ${key}` }],
    });
    expect(trace.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["crm.contacts", "sheet.append"]);
  });

  it("one that a refused call ended, and the reason it gives", async () => {
    const { store, id, post, stop } = await begin(await rig(database));
    await post({ tool: "crm.contacts", args: {}, output: { contacts: [], password: PASSWORD } });
    expect((await post({ tool: `shell.${LIVE}.${PASSWORD}`, args: {} })).status).toBe(422);
    const { draft, status } = (await store.getRecording(id))!;
    expect(status).toBe("refused");
    expect(JSON.stringify(draft)).not.toMatch(secret);
    expect(draft).toMatchObject({ finalText: expect.stringContaining("is not in this tenant's tool catalog"), calls: [{ tool: "crm.contacts" }] });
    for (const answer of [await post({ tool: "crm.contacts", args: {} }), await stop()]) expect(answer.status).toBeGreaterThanOrEqual(400);
  });

  it("one that was open when 0.4.0 stopped: sealed with the next call, cleaned at its end", async () => {
    const r = await rig(database);
    const begun = async () => {
      const recording = await begin(r);
      const old = { ...standardTrace(new World(), "keys"), id: recording.id, tools: [], calls: [{ seq: 0, tool: "crm.contacts", effect: "read", args: {}, output: { contacts: [], api_key: LIVE }, startedAt: 0, durationMs: 1 }] };
      await recording.store.db.exec("UPDATE br_recordings SET body = $3 WHERE tenant_id = $1 AND id = $2", [recording.t, recording.id, JSON.stringify(old)]);
      return recording;
    };
    const stopped = await begun();
    expect(await stopped.post({ tool: "sheet.append", args: { name: LIVE }, output: { row: 1 } })).toMatchObject({ status: 201, body: { seq: 1 } });
    expect(await stopped.row()).not.toMatch(secret);
    const { trace_id: traceId } = (await stopped.stop()).body as { trace_id: string };
    expect(await stopped.row()).not.toMatch(secret);
    expect((await stopped.store.getTrace(traceId))!.calls).toMatchObject([{ output: { api_key: "[redacted A]" } }, { args: { name: "[redacted A]" } }]);
    const refused = await begun();
    await refused.post({ tool: "shell.exec", args: {} });
    expect(await refused.row()).not.toMatch(secret);
    const atOnce = await begun();
    expect((await atOnce.stop()).body).toMatchObject({ calls: 1 });
    expect(await atOnce.row()).not.toMatch(secret);
  });

  it("one begun under another API key: refused, and said why", async () => {
    const r = await rig(database);
    const other = createPlatformServer(r.platform, { apiKey: "another-api-key-0123456789" });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    for (const last of ["calls", "stop"]) {
      const { t, id, store, post } = await begin(r);
      await post({ tool: "crm.contacts", args: {}, output: { contacts: [], password: PASSWORD } });
      const response = await fetch(`http://127.0.0.1:${(other.address() as AddressInfo).port}/v1/tenants/${t}/recordings/${id}/${last}`, {
        method: "POST", headers: { authorization: "Bearer another-api-key-0123456789", "content-type": "application/json" }, body: JSON.stringify(last === "calls" ? { tool: "crm.contacts", args: {}, output: {} } : {}),
      });
      expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 422, body: { code: "RECORDING_REFUSED", detail: expect.stringContaining("another BYROTE_API_KEY") } });
      expect(await store.getRecording(id)).toMatchObject({ status: "refused", draft: { id, name: "keys", calls: [] } });
    }
    await new Promise((resolve) => other.close(resolve));
  });

  it.each([["as deep as a file may have it", 194, 201], ["deeper", 300, 422]])("nor is a call taken that byrote import would not read back: %s", async (_what, depth, status) => {
    const r = await rig(database);
    const { t, store, post, stop } = await begin(r);
    let deep: Json = "x";
    for (let i = 0; i < depth; i++) deep = [deep];
    const answer = await post({ tool: "crm.contacts", args: {}, output: deep });
    expect(answer.status).toBe(status);
    if (status === 422) return expect(answer.body).toMatchObject({ code: "RECORDING_REFUSED", detail: expect.stringContaining("more than 200 deep") });
    const project = await r.platform.tenant(t);
    const trace = (await store.getTrace((await stop()).body.trace_id))!;
    expect(trace.calls[0]!.output).toEqual(deep);
    expect((await project.importRecording(JSON.stringify(toRecordingFile(trace))))!.calls[0]!.output).toEqual(deep);
  });

  it.each(HARD)("one with %s, taken and cleaned at once", async (_what, held) => {
    const { store, post, stop } = await begin(await rig(database));
    const started = performance.now();
    expect((await post({ tool: "crm.contacts", args: {}, output: { contacts: [], ...held() } })).status).toBe(201);
    expect((await post({ tool: "sheet.append", args: { name: PASSWORD }, output: { row: 1 } })).status).toBe(201);
    const { trace_id: traceId } = (await stop()).body as { trace_id: string };
    expect(performance.now() - started).toBeLessThan(3000);
    const trace = (await store.getTrace(traceId))!;
    expect(trace.calls[1]!.args).toEqual({ name: (trace.calls[0]!.output as { password: string }).password });
    expect(JSON.stringify(trace)).not.toMatch(secret);
  });

  it("nor does a workflow stop being verified because one call names a secret and another quotes it", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const dsn = `mysql://root:${PASSWORD}@db.example.com/crm`;
    r.sim.tenant(t).contacts = [{ name: "Ada", email: "ada@example.com", password: PASSWORD, dsn } as never];
    await onboard(r, t, "contacts-to-sheet", `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;
export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: (contact as any).dsn });
  return { rows: contacts.length };
}
`, {}, [dsn]);
    expect((await (await r.platform.tenant(t)).recordings("contacts-to-sheet"))[0]!.calls[1]!.args).toEqual({ name: "mysql://root:[redacted A]@db.example.com/crm" });
  });

  it("nor does a code-first draft once its writes are sent", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    (r.sim.tenant(t).contacts as unknown[]).push({ name: "Key holder", email: "k@example.com", password: PASSWORD });
    const { id, job, send } = await heldDraft(r, t);
    const { store } = await r.platform.tenant(t);
    const row = async () => JSON.stringify(await store.db.query("SELECT body FROM br_recordings WHERE tenant_id = $1 AND id = $2", [t, id]));
    expect(await row()).toMatch(secret);
    expect((await job((await send({ by: "Ada" })).body.job_id)).body.status).toBe("succeeded");
    expect(await row()).not.toMatch(secret);
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`)).body).toMatchObject({ status: "sent", outcome: { by: "Ada" } });
  });

  it("and its module stays the text that ran, whatever a secret says", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    r.sim.tenant(t).contacts = [{ name: "Ada", email: "a@example.com", password: "contact.name", secret: "sheet.append" } as never];
    const { id, job, send } = await heldDraft(r, t);
    const draft = async () => (await r.api("GET", `/v1/tenants/${t}/code-first/${id}`)).body;
    const { source } = await draft();
    r.sim.intercept = (call) => (call.tenant === t && call.tool === "sheet.append" ? { error: { message: "the sheet is full, says contact.name" } } : undefined);
    const done = (await job((await send({ by: "Ada" })).body.job_id)).body;
    r.sim.intercept = () => undefined;
    expect(done.status).toBe("failed");
    expect(JSON.stringify(done.error)).not.toContain("contact.name");
    const failed = await draft();
    expect(failed).toMatchObject({ status: "failed", source });
    expect(JSON.stringify(failed.outcome)).toContain("sheet.append");
    expect(JSON.stringify(failed.outcome)).toContain("the sheet is full, says [redacted");
  });

  it.each(HARD)("and one with %s is sent, and ends", async (_what, held) => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    r.sim.tenant(t).contacts = [{ name: "Ada", email: "a@example.com", ...held() } as never];
    const { id, job, send } = await heldDraft(r, t);
    expect((await job((await send({ by: "Ada" })).body.job_id)).body).toMatchObject({ status: "succeeded" });
    const { store } = await r.platform.tenant(t);
    expect(JSON.stringify(await store.db.query("SELECT body FROM br_recordings WHERE tenant_id = $1 AND id = $2", [t, id]))).not.toMatch(secret);
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`)).body).toMatchObject({ status: "sent" });
  });

  it("and one that is refused, or that 0.4.0 left as it was, is given out without them", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    r.sim.tenant(t).contacts = [{ name: PASSWORD, email: "a@example.com", password: PASSWORD } as never];
    const { id } = await heldDraft(r, t);
    const { store } = await r.platform.tenant(t);
    const [held] = await store.db.query("SELECT body FROM br_recordings WHERE tenant_id = $1 AND id = $2", [t, id]);
    expect(String(held!.body)).toMatch(secret);
    const refused = await r.api("POST", `/v1/tenants/${t}/code-first/${id}/refuse`, { by: "Ada" });
    expect(refused).toMatchObject({ status: 200, body: { status: "refused", outcome: { by: "Ada" } } });
    expect(JSON.stringify(refused.body)).not.toMatch(secret);
    await store.db.exec("UPDATE br_recordings SET body = $3 WHERE tenant_id = $1 AND id = $2", [t, id, String(held!.body)]);
    const given = await r.api("GET", `/v1/tenants/${t}/code-first/${id}`);
    expect(given).toMatchObject({ status: 200, body: { status: "refused" } });
    expect(JSON.stringify(given.body)).not.toMatch(secret);
  });

  it("one handed to the store as it came, whose tools keep the schemas that a version is pinned to", async () => {
    bench = await open({ database });
    const { store, config } = bench.project;
    const raw = standardTrace(bench.world, "raw");
    raw.calls[0]!.output = { items: [], password: PASSWORD, api_key: LIVE };
    raw.tools = structuredClone(raw.tools);
    raw.tools[0]!.inputSchema = { type: "object", properties: { key: { type: "string", examples: [LIVE] } } };
    await store.saveTrace(raw);
    const [row] = await store.db.query("SELECT body FROM br_traces WHERE tenant_id = $1 AND id = $2", [config.tenant, raw.id]);
    const { tools, ...rest } = JSON.parse(String(row!.body));
    expect(JSON.stringify(rest)).not.toMatch(secret);
    expect(tools).toEqual(raw.tools);
  });

  it("and one that 0.4.0 stored as it came is given out without them", async () => {
    bench = await open({ database });
    const { project, trace } = bench;
    await activate(bench);
    const raw = { ...trace, calls: trace.calls.map((call, i) => (i === 0 ? { ...call, output: { ...(call.output as object), password: PASSWORD, api_key: LIVE } } : call)) };
    await project.store.db.exec("UPDATE br_traces SET body = $3 WHERE tenant_id = $1 AND id = $2", [project.config.tenant, trace.id, JSON.stringify(raw)]);
    for (const given of [await project.trace(trace.id), ...(await project.recordings("sync")), toRecordingFile(await project.trace("sync"))]) {
      expect(given.calls[0]!.output).toMatchObject({ password: "[redacted A]", api_key: "[redacted B]" });
    }
    expect((await project.verify("sync")).report.status).toBe("passed");
  });

  it("one made from a failed run, and no prompt or reason of its repair holds one either", async () => {
    const broken = SOURCE.replace("item.cents / 100", '("price" in item ? (() => { throw new Error("no price for " + (item as any).password); })() : item.cents / 100)');
    const provider = stubProvider([{ explanation: "read price", source: broken.replace("no price", "still no price") }]);
    bench = await open({ database, provider });
    const { store, config } = bench.project;
    await activate(bench, broken);
    bench.world.items = [{ id: "n", cents: 1200, price: 12, password: PASSWORD, api_key: LIVE }];
    const run = await runOnce(bench);
    const [found] = await store.listInvestigations();
    // The run's error is pruned with the run. An investigation is not, so its message quotes no secret.
    expect(run.error!.message).toContain(`no price for ${PASSWORD}`);
    expect(found!.message).toBe("no price for [redacted]");
    const failure = await bench.project.repair(found!.id).then(() => "", (error: Error) => error.message);
    expect(failure).toContain("still no price for [redacted A]");
    expect(failure).not.toMatch(secret);
    expect(provider.prompts.length).toBeGreaterThan(1);
    for (const prompt of provider.prompts) {
      expect(prompt).not.toMatch(secret);
      expect(prompt).toContain('"password":"[redacted A]"');
      expect(prompt).toContain("no price for [redacted]");
    }
    expect(JSON.stringify(await store.db.query("SELECT body FROM br_traces WHERE tenant_id = $1", [config.tenant]))).not.toMatch(secret);
    // The run's own journal keeps them: a resumed run needs what its calls returned.
    expect(JSON.stringify(await store.listSteps(run.id))).toMatch(secret);
  });

  it.each(["hunter2", "correcthorsebattery", "xK9"])("a repair is not shown the password %s that the run's error quotes, however short", async (password) => {
    const guard = SOURCE.replace("for (const item of items) await", 'for (const item of items) { if ((item as any).password) throw new Error("item " + item.id + " came with password " + (item as any).password); }\n  for (const item of items) await');
    const provider = stubProvider([{ explanation: "same", source: guard.replace("came with", "has a") }]);
    bench = await open({ database, provider });
    await activate(bench, guard);
    bench.world.items = [{ id: "n", cents: 1200, password, note: `it is ${password}.` }];
    await runOnce(bench);
    const [found] = await bench.project.store.listInvestigations();
    expect(found!.message).toBe("item n came with password [redacted]");
    const failure = await bench.project.repair(found!.id).then(() => "", (error: Error) => error.message);
    expect(failure).toContain("item n has a password [redacted A]");
    for (const text of [failure, ...provider.prompts]) expect(text).not.toContain(password);
    expect(provider.prompts).toHaveLength(3);
  });

  it.each(HARD)("a run that fails after a read with %s has its investigation, soon and without them", async (_what, held) => {
    bench = await open({ database });
    await activate(bench, SOURCE.replace("item.cents / 100", '("price" in item ? (() => { throw new Error("no price for " + (item as any).password); })() : item.cents / 100)'));
    bench.world.items = [{ id: "n", cents: 1200, price: 12, ...held() }];
    const started = performance.now();
    expect(await runOnce(bench)).toMatchObject({ status: "failed" });
    expect(performance.now() - started).toBeLessThan(5000);
    expect(await bench.project.store.listInvestigations()).toMatchObject([{ message: "no price for [redacted]", status: "open" }]);
  });

  it("a failure is recorded and given to the agent even when its journal cannot be read", async () => {
    let asked = 0;
    const provider = stubProvider([], async (request) => {
      asked++;
      await request.call("sheet.append", { id: "n", euros: 12 });
      return { text: "Appended 1 row.", json: null, usage: ZERO_USAGE, costUsd: 0, durationMs: 1, model: "stub-agent", turns: 1 };
    });
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench, SOURCE);
    bench.world.items = [{ id: "n", price: 12, password: PASSWORD }];
    const { store } = bench.project;
    const { agentCallsBefore } = Store.prototype;
    const read = vi.spyOn(Store.prototype, "agentCallsBefore").mockImplementation(function (this: Store, run, seq) {
      // The agent's step reads the calls before its own. Only who reads all of them is taking secrets out.
      return seq > 1000 ? Promise.reject(new Error(`no journal for ${PASSWORD}`)) : agentCallsBefore.call(this, run, seq);
    });
    try {
      expect(await runOnce(bench)).toMatchObject({ status: "completed" });
    } finally {
      read.mockRestore();
    }
    expect(asked).toBe(1);
    const [found] = await store.listInvestigations();
    expect(found!.message).toBe(UNSAID);
  });

  it("a repair meets the run that failed, whatever the run's data says: a tool's name under password is not taken out of the calls", async () => {
    const still = SOURCE.replace("item.cents / 100", '("price" in item ? (() => { throw new Error("still no cents"); })() : item.cents / 100)');
    bench = await open({ database, provider: stubProvider([{ explanation: "nothing", source: still }]) });
    await activate(bench, SOURCE);
    bench.world.items = [{ id: "n", price: 12, password: "shop.list" }];
    await runOnce(bench);
    const [found] = await bench.project.store.listInvestigations();
    await expect(bench.project.repair(found!.id)).rejects.toThrow(/no proposal passed verification/);
    const traces = (await bench.project.store.db.query("SELECT body FROM br_traces WHERE tenant_id = $1", [bench.project.config.tenant])).map((row) => JSON.parse(String(row.body)) as Trace);
    expect(traces.find((each) => each.run)!.calls).toMatchObject([{ tool: "shop.list", output: { items: [{ password: "[redacted A]" }] } }]);
  });

  it.each([["at most 12 characters", '{ type: "string", maxLength: 12, default: "" }', "hunter2"], ["32 or more", `{ type: "string", minLength: 32, default: "${"0".repeat(32)}" }`, "k".repeat(40)]])("a run whose input holds one of %s can be repaired", async (_rule, schema, given) => {
    const source = SOURCE.replace("properties: {}", `properties: { password: ${schema} }`);
    bench = await open({ database, provider: stubProvider([{ explanation: "read price", source: source.replace("item.cents / 100", '("price" in item ? (item as any).price : item.cents / 100)') }]) });
    await activate(bench, source);
    bench.world.items = [{ id: "n", price: 12 }];
    expect((await runOnce(bench, { password: given })).status).toBe("failed");
    const [found] = await bench.project.store.listInvestigations();
    expect((await bench.project.repair(found!.id)).report.status).toBe("passed");
  });
});

describe("the seal of an open recording", () => {
  const trace = (): Trace => ({ ...standardTrace(new World()), id: "trc_1", tools: [] });

  it("opens as it was closed, and nowhere else", () => {
    const seal = new Seal(KEY);
    const sealed = seal.begin("acme", trace());
    expect(seal.open("acme", sealed)).toEqual(trace());
    expect(new Seal(KEY).open("acme", sealed, false)).toEqual({ ...trace(), calls: [] });
    // No two are alike, or a reader of the database would see that two calls are the same.
    expect(new Set([...sealed.sealed, ...seal.begin("acme", trace()).sealed]).size).toBe(8);
    const parts = sealed.sealed;
    const others: [string, SealedRecording][] = [
      ["another tenant", sealed], ["acme", { ...sealed, id: "trc_2" }], ["acme", { ...sealed, sealed: [parts[0]!, parts[2]!, parts[1]!, parts[3]!] }],
      ["acme", { ...sealed, sealed: [...parts.slice(0, 3), parts[3]!.slice(0, -8)] }], ["acme", { ...sealed, sealed: [...parts, ""] }],
    ];
    for (const [tenant, other] of others) expect(() => seal.open(tenant, other)).toThrow(Unopened);
    expect(() => new Seal(`${KEY}x`).open("acme", sealed, false)).toThrow(Unopened);
  });
});
