import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/store.js";
import type { Trace } from "../src/types.js";
import { DATABASES, open, SOURCE, stubProvider } from "./helpers.js";
import { onboard, rig, runToEnd, stall, unique, type Rig } from "./platform-rig.js";

afterEach(() => void vi.restoreAllMocks());

const WORKFLOW = "contacts-to-sheet";
const { getTrace } = Store.prototype;

/** Copies of the onboarded recording, `padding` characters larger, stored under their own ids. */
async function copies(r: Rig, tenant: string, count: number, padding = 0): Promise<string[]> {
  const { store } = await r.platform.tenant(tenant);
  const [first] = await store.recordings(WORKFLOW);
  const made = Array.from({ length: count }, (_, i): Trace => ({ ...first!, id: `trc_${unique()}${i}`, finalText: "x".repeat(padding), startedAt: first!.startedAt + i + 1 }));
  for (const trace of made) await store.saveTrace(trace);
  return made.map((trace) => trace.id);
}

describe.each(DATABASES)("what one compile reads, on %s", (database) => {
  const setUp = async (recordings?: { count: number; bytes: number }, slots?: { perTenant: number; total: number; waiting: number }) => {
    const r = await rig(database, { ...(recordings ? { recordings } : {}), ...(slots ? { jobs: slots } : {}) });
    const t = `acme-${unique()}`;
    await onboard(r, t);
    const reads = vi.spyOn(Store.prototype, "getTrace");
    const compile = (body: object) => r.api("POST", `/v1/tenants/${t}/workflows/${WORKFLOW}/compile`, body as never);
    const ended = (jobId: string) => r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${jobId}`), (j) => j.body.status !== "running", "the compile").then((j) => j.body);
    const jobs = async () => (await r.platform.db.query(`SELECT id FROM br_jobs WHERE tenant_id = $1 AND kind = 'compile'`, [t])).length;
    return { r, t, reads, compile, ended, jobs };
  };

  it("is each recording once, however often a request names it, and nothing before the request is taken on", async () => {
    const { r, t, reads, compile, ended } = await setUp();
    const [id] = await copies(r, t, 1);
    reads.mockClear();
    const readAtAnswer: number[] = [];
    const createJob = Store.prototype.createJob;
    vi.spyOn(Store.prototype, "createJob").mockImplementation(function (this: Store, ...args) {
      readAtAnswer.push(reads.mock.calls.length);
      return createJob.apply(this, args);
    });
    const answer = await compile({ trace_id: id, trace_ids: Array(400).fill(id), only: true });
    expect(answer.status).toBe(202);
    await ended(answer.body.job_id);
    expect(readAtAnswer).toEqual([0]);
    expect(reads.mock.calls.length).toBe(1);
  });

  it("is refused past the number allowed, the workflow's own recordings among them, and none is read", async () => {
    const { r, t, reads, compile, jobs } = await setUp({ count: 3, bytes: 1 << 20 });
    const ids = await copies(r, t, 4);
    reads.mockClear();
    const named = await compile({ trace_ids: ids, only: true });
    expect(named).toMatchObject({ status: 413, body: { code: "TOO_LARGE", detail: expect.stringContaining("4 recordings, and one compile reads at most 3") } });
    // Three more, and the one the workflow has.
    const joined = await compile({ trace_ids: ids.slice(0, 3) });
    expect(joined).toMatchObject({ status: 413, body: { code: "TOO_LARGE", detail: expect.stringContaining("4 recordings, and the limit is 3") } });
    expect(await jobs()).toBe(0);
    expect(reads).not.toHaveBeenCalled();
    expect((await compile({ trace_ids: ids.slice(0, 3), only: true })).status).toBe(202);
  });

  it("is refused past the bytes allowed, and none is read", async () => {
    const { r, t, reads, compile, jobs } = await setUp({ count: 100, bytes: 200_000 });
    const ids = await copies(r, t, 3, 80_000);
    reads.mockClear();
    const answer = await compile({ trace_ids: ids, only: true });
    expect(answer).toMatchObject({ status: 413, body: { code: "TOO_LARGE", detail: expect.stringMatching(/24\d{4} bytes of recordings, and the limit is 200000/) } });
    expect(await jobs()).toBe(0);
    expect(reads).not.toHaveBeenCalled();
    expect((await compile({ trace_ids: ids.slice(0, 2), only: true })).status).toBe(202);
  });

  it("still says which recording is not there, and takes a name for the latest recording of that name", async () => {
    const { r, t, compile, ended } = await setUp();
    const ids = await copies(r, t, 2);
    expect(await compile({ trace_ids: [ids[0]!, "trc_none"] })).toMatchObject({ status: 404, body: { detail: "there is no recording called trc_none" } });
    const { store } = await r.platform.tenant(t);
    expect(Object.fromEntries(await store.traceSizes([WORKFLOW, ids[0]!, "trc_none"]))).toMatchObject({ [WORKFLOW]: { id: ids[1] }, [ids[0]!]: { id: ids[0] } });
    // Another tenant's recording is not there either.
    const other = await r.platform.tenant(`other-${unique()}`);
    expect((await other.store.traceSizes([ids[0]!, WORKFLOW])).size).toBe(0);
    const answer = await compile({ trace_id: WORKFLOW, only: true });
    expect(answer.status).toBe(202);
    await ended(answer.body.job_id);
  });

  it("bounds a repair too, and the list of a workflow's recordings can still be read to drop some", async () => {
    const { r, t, reads } = await setUp({ count: 2, bytes: 1 << 20 });
    const project = await r.platform.tenant(t);
    await project.store.addRecordings(WORKFLOW, await copies(r, t, 3));
    vi.spyOn(Store.prototype, "getInvestigation").mockResolvedValue({ id: "inv_1", workflow: WORKFLOW } as never);
    reads.mockClear();
    await expect(project.repair("inv_1")).rejects.toMatchObject({ code: "TOO_LARGE", message: expect.stringContaining("3 recordings, and the limit is 2") });
    expect(reads).not.toHaveBeenCalled();
    const listed = await r.api("GET", `/v1/tenants/${t}/workflows/${WORKFLOW}/recordings`);
    expect(listed.body.items).toHaveLength(3);
    expect(listed.body.items[0]).toMatchObject({ writes: 2, run_id: null });
  });

  it("answers a repair past the limit with the 413 itself, and starts no job", async () => {
    const { r, t, reads } = await setUp({ count: 2, bytes: 1 << 20 });
    const { store } = await r.platform.tenant(t);
    const ids = await copies(r, t, 3);
    await store.addRecordings(WORKFLOW, ids);
    r.sim.intercept = (call) => (call.tenant === t && call.tool === "sheet.append" ? { error: { message: "the sheet is full" } } : undefined);
    await runToEnd(r, t);
    // The run's end is stored before its investigation: wait for the second.
    const [investigation] = (await r.until(() => r.api("GET", `/v1/tenants/${t}/investigations`), (found) => found.body.items.length === 1, "the investigation")).body.items;
    const repair = () => r.api("POST", `/v1/tenants/${t}/investigations/${investigation.id}/repair`, {});
    reads.mockClear();
    expect(await repair()).toMatchObject({ status: 413, body: { code: "TOO_LARGE", detail: expect.stringContaining("3 recordings, and the limit is 2. Drop some") } });
    expect(await r.platform.db.query(`SELECT id FROM br_jobs WHERE tenant_id = $1 AND kind = 'repair'`, [t])).toHaveLength(0);
    expect(reads).not.toHaveBeenCalled();
    // At the limit, not past it.
    expect((await r.api("DELETE", `/v1/tenants/${t}/workflows/${WORKFLOW}/recordings/${ids[0]}`)).status).toBeLessThan(300);
    expect((await repair()).status).toBe(202);
  });

  it("is measured again when a compile that waited begins", async () => {
    const { r, t, compile, ended } = await setUp({ count: 2, bytes: 1 << 20 }, { perTenant: 1, total: 4, waiting: 4 });
    const { store } = await r.platform.tenant(t);
    const ids = await copies(r, t, 3);
    await store.addRecordings(WORKFLOW, [ids[0]!]);
    const before = await stall(r, t);
    try {
      await before.start();
      const waits = await compile({ trace_id: ids[1]! });
      expect(waits).toMatchObject({ status: 202, body: { waiting: true } });
      await store.addRecordings(WORKFLOW, [ids[2]!]);
      before.release();
      expect(await ended(waits.body.job_id)).toMatchObject({ status: "failed", error: { code: "TOO_LARGE", message: expect.stringContaining("3 recordings, and the limit is 2") } });
    } finally {
      before.release();
    }
  });

  it("goes to the model the tenant has when the compile begins, not when it was asked for", async () => {
    const { r, t, compile, ended } = await setUp(undefined, { perTenant: 1, total: 4, waiting: 4 });
    const [id] = await copies(r, t, 1);
    const before = await stall(r, t);
    try {
      await before.start();
      const waits = await compile({ trace_id: id, only: true });
      expect(waits).toMatchObject({ status: 202, body: { waiting: true } });
      expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "byrote" })).status).toBe(200);
      before.release();
      // The rig's own provider answers nothing, and says so. The platform's model would have.
      expect(await ended(waits.body.job_id)).toMatchObject({ status: "failed", error: { message: expect.stringContaining("the stub model was not expected to be called") } });
    } finally {
      before.release();
    }
  });

  it("lets others have a turn between two recordings", async () => {
    const { r, t, reads } = await setUp();
    const { store } = await r.platform.tenant(t);
    const ids = await copies(r, t, 5);
    const order: string[] = [];
    reads.mockImplementation(async function (this: Store, ref) {
      order.push("read");
      setImmediate(() => order.push("other"));
      return getTrace.call(this, ref);
    });
    expect((await store.readTraces([...ids.slice(0, 2), "trc_none", ...ids.slice(2)])).map((trace) => trace.id)).toEqual(ids);
    expect(order.join(" ")).not.toContain("read read");
  });

  it("on your own machine is every recording, each read once", async () => {
    const bench = await open({ database, provider: stubProvider([{ source: SOURCE }]) });
    try {
      const reads = vi.spyOn(Store.prototype, "getTrace");
      const result = await bench.project.compile([bench.trace.id, bench.trace.id, bench.trace.name]);
      expect(result.version.traceIds).toEqual([bench.trace.id]);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      await bench.project.close();
    }
  });
});
