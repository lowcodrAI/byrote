import { afterEach, describe, expect, it } from "vitest";
import { toRecordingFile } from "../src/record/file.js";
import type { Json } from "./api.js";
import { activate, DATABASES, open, runOnce, SOURCE, standardTrace, stubProvider, type Bench } from "./helpers.js";
import { rig, unique } from "./platform-rig.js";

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
    const provider = stubProvider([{ explanation: "read price", source: broken }]);
    bench = await open({ database, provider });
    const { store, config } = bench.project;
    await activate(bench);
    bench.world.items = [{ id: "n", price: 12, password: PASSWORD, api_key: LIVE }];
    const run = await runOnce(bench);
    const [found] = await store.listInvestigations();
    const failure = await bench.project.repair(found!.id).then(() => "", (error: Error) => error.message);
    expect(failure).toContain("no price for [redacted A]");
    expect(failure).not.toMatch(secret);
    expect(provider.prompts.length).toBeGreaterThan(1);
    for (const prompt of provider.prompts) {
      expect(prompt).not.toMatch(secret);
      expect(prompt).toContain('"password":"[redacted A]"');
    }
    expect(JSON.stringify(await store.db.query("SELECT body FROM br_traces WHERE tenant_id = $1", [config.tenant]))).not.toMatch(secret);
    // The run's own journal keeps them: a resumed run needs what its calls returned.
    expect(JSON.stringify(await store.listSteps(run.id))).toMatch(secret);
  });
});
