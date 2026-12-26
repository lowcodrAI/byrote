import { afterEach, describe, expect, it } from "vitest";
import { toRecordingFile } from "../src/record/file.js";
import type { Json } from "./api.js";
import { activate, DATABASES, open, runOnce, SOURCE, standardTrace, stubProvider, type Bench } from "./helpers.js";
import { heldDraft, rig, unique } from "./platform-rig.js";

// Built at run time so that no scanner mistakes this file for a leak.
const LIVE = ["sk", "live", "abcdefghijklmnop1234"].join("_");
const PASSWORD = "hunter2-not-real";
const secret = new RegExp(`${LIVE}|${PASSWORD}`);

describe.each(DATABASES)("what is stored of a recording holds no secret, on %s", (database) => {
  let bench: Bench | undefined;
  afterEach(async () => { await bench?.project.close(); bench = undefined; });

  it("one a platform sends call by call, from its first call on, with one letter per secret", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const at = `/v1/tenants/${t}/recordings`;
    await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] } });
    const { id } = (await r.api("POST", at, { name: "keys", task: `Copy the key, not ${LIVE}` })).body as { id: string };
    const { db } = (await r.platform.tenant(t)).store;
    const stored = async () => JSON.stringify([
      await db.query("SELECT body FROM br_recordings WHERE tenant_id = $1", [t]), await db.query("SELECT body FROM br_traces WHERE tenant_id = $1", [t]),
    ]);
    const post = async (call: Json) => expect((await r.api("POST", `${at}/${id}/calls`, call)).status).toBe(201);
    await post({ tool: "crm.contacts", args: {}, output: { contacts: [], password: PASSWORD, api_key: LIVE } });
    expect(await stored()).not.toMatch(secret);
    await post({ tool: "sheet.append", args: { name: LIVE }, output: { row: 1 } });
    await post({ tool: "sheet.append", args: { name: "x" }, error: `401 for ${LIVE}` });
    expect(await stored()).not.toMatch(secret);
    // Known again by a hash that someone with the database alone cannot test a guess against.
    const draft = (await (await r.platform.tenant(t)).store.getRecording(id))!.draft;
    expect(Object.values(draft.secrets!).sort()).toEqual(["A", "B"]);
    expect(Object.keys(draft.secrets!).join()).toMatch(/^[0-9a-f]{64},[0-9a-f]{64}$/);

    const { trace_id: traceId } = (await r.api("POST", `${at}/${id}/stop`, { result: `Done with ${LIVE}` })).body as { trace_id: string };
    expect(await stored()).not.toMatch(secret);
    expect(await stored()).not.toContain('secrets');
    const trace = (await r.api("GET", `/v1/tenants/${t}/traces/${traceId}`)).body;
    expect(trace).toMatchObject({
      task: "Copy the key, not [redacted A]", finalText: "Done with [redacted A]",
      calls: [{ output: { password: "[redacted B]", api_key: "[redacted A]" } }, { args: { name: "[redacted A]" } }, { error: "401 for [redacted A]" }],
    });
    expect(trace.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["crm.contacts", "sheet.append"]);
  });

  it("one that a refused call ended", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { id } = (await r.api("POST", `/v1/tenants/${t}/recordings`, { name: "keys", task: "x" })).body as { id: string };
    expect((await r.api("POST", `/v1/tenants/${t}/recordings/${id}/calls`, { tool: `shell.${LIVE}`, args: { password: PASSWORD } })).status).toBe(422);
    const { draft, status } = (await (await r.platform.tenant(t)).store.getRecording(id))!;
    expect(status).toBe("refused");
    expect(JSON.stringify(draft)).not.toMatch(secret);
    expect(draft.secrets).toBeUndefined();
  });

  it("one that was open when 0.4.0 stopped, once it ends, with one letter for a secret in its old and its new calls", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { store } = await r.platform.tenant(t);
    const body = async (id: string) => JSON.stringify(await store.db.query("SELECT body FROM br_recordings WHERE tenant_id = $1 AND id = $2", [t, id]));
    const begun = async () => {
      const { id } = (await r.api("POST", `/v1/tenants/${t}/recordings`, { name: "keys", task: "x" })).body as { id: string };
      const { secrets: _, ...old } = (await store.getRecording(id))!.draft;
      old.calls = [{ seq: 0, tool: "crm.contacts", effect: "read", args: {}, output: { contacts: [], api_key: LIVE }, startedAt: 0, durationMs: 1 }];
      await store.db.exec("UPDATE br_recordings SET body = $3 WHERE tenant_id = $1 AND id = $2", [t, id, JSON.stringify(old)]);
      return id;
    };
    const stopped = await begun();
    await r.api("POST", `/v1/tenants/${t}/recordings/${stopped}/calls`, { tool: "sheet.append", args: { name: LIVE }, output: { row: 1 } });
    const { trace_id: traceId } = (await r.api("POST", `/v1/tenants/${t}/recordings/${stopped}/stop`, {})).body as { trace_id: string };
    expect(await body(stopped)).not.toMatch(secret);
    expect((await store.getTrace(traceId))!.calls).toMatchObject([{ output: { api_key: "[redacted A]" } }, { args: { name: "[redacted A]" } }]);
    const refused = await begun();
    await r.api("POST", `/v1/tenants/${t}/recordings/${refused}/calls`, { tool: "shell.exec", args: {} });
    expect(await body(refused)).not.toMatch(secret);
  });

  it("one with a mark that a tool returned, which has a letter of its own", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { id } = (await r.api("POST", `/v1/tenants/${t}/recordings`, { name: "keys", task: "x" })).body as { id: string };
    const post = (output: Json) => r.api("POST", `/v1/tenants/${t}/recordings/${id}/calls`, { tool: "crm.contacts", args: {}, output });
    await post({ contacts: [{ note: "[redacted A]" }], password: PASSWORD });
    await post({ contacts: [{ note: "[redacted B]" }], password: PASSWORD, said: `it is ${PASSWORD}` });
    expect((await (await r.platform.tenant(t)).store.getRecording(id))!.draft.calls.map((call) => call.output)).toEqual([
      { contacts: [{ note: "[redacted A]" }], password: "[redacted B]" }, { contacts: [{ note: "[redacted C]" }], password: "[redacted B]", said: "it is [redacted B]" },
    ]);
  });

  it("nor is a call taken that nests deeper than byrote reads", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { id } = (await r.api("POST", `/v1/tenants/${t}/recordings`, { name: "keys", task: "x" })).body as { id: string };
    let deep: Json = [];
    for (let i = 0; i < 3_000; i++) deep = [deep];
    expect(await r.api("POST", `/v1/tenants/${t}/recordings/${id}/calls`, { tool: "crm.contacts", args: {}, output: deep })).toMatchObject({ status: 422, body: { code: "RECORDING_REFUSED", detail: expect.stringContaining("more than 200 deep") } });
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
      expect(prompt).toContain("no price for [redacted A]");
    }
    expect(JSON.stringify(await store.db.query("SELECT body FROM br_traces WHERE tenant_id = $1", [config.tenant]))).not.toMatch(secret);
    // The run's own journal keeps them: a resumed run needs what its calls returned.
    expect(JSON.stringify(await store.listSteps(run.id))).toMatch(secret);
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
