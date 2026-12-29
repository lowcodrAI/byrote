import { afterEach, describe, expect, it, vi } from "vitest";
import { JobSlots, type Turn } from "../src/platform/jobs.js";
import { Platform } from "../src/platform/platform.js";
import { Store } from "../src/store.js";
import { DATABASES, stubProvider } from "./helpers.js";
import { onboard, rig, runToEnd, stall, unique } from "./platform-rig.js";

// compile, verify, repair and code-first start and answer 202 at once. Nothing used to count them: one tenant could
// start as many sandbox children as it sent requests, and slow the thread that serves every tenant.

afterEach(() => void vi.restoreAllMocks());

const verifyPath = (tenant: string) => `/v1/tenants/${tenant}/workflows/contacts-to-sheet/versions/1/verify`;

describe.each(DATABASES)("a platform's jobs on %s", (database) => {
  it("run a few at a time for each tenant, say when they wait, and are refused past the bound, while another tenant's go on", async () => {
    const r = await rig(database, { jobs: { perTenant: 2, total: 3, waiting: 4 } });
    const [a, b] = [`mallory-${unique()}`, `acme-${unique()}`];
    await onboard(r, a);
    await onboard(r, b);
    const project = await r.platform.tenant(a);
    const run = await project.store.createRun({ workflow: "contacts-to-sheet", version: 1, trigger: "api", input: {} });
    const found = await project.store.recordFailure(run.run, "sheet.append", { code: "TOOL_ERROR", message: "no" });
    const stalled = await stall(r, a);
    try {
      const running = [await stalled.start(), await stalled.start()];
      expect(running.map((each) => each.body)).toEqual([0, 1].map(() => ({ job_id: expect.any(String), status: "running", waiting: false })));
      await r.until(async () => stalled.asked(), (n) => n === 2, "two jobs to reach the model");

      // Every kind of job takes its place in the same line.
      const trace = (await project.recordings("contacts-to-sheet"))[0]!.id;
      const waiting = [
        await r.api("POST", verifyPath(a), {}),
        await r.api("POST", `/v1/tenants/${a}/workflows/contacts-to-sheet/compile`, { trace_id: trace }),
        await r.api("POST", `/v1/tenants/${a}/investigations/${found.id}/repair`, {}),
        await stalled.start(),
      ];
      for (const each of waiting) expect(each).toMatchObject({ status: 202, body: { status: "running", waiting: true } });
      for (const each of waiting) expect(await stalled.job(each)).toMatchObject({ status: "running", waiting: true, ended_at: null });
      for (const each of running) expect(await stalled.job(each)).toMatchObject({ status: "running", waiting: false });

      const refused = await r.api("POST", verifyPath(a), {});
      expect(refused).toMatchObject({ status: 429, body: { status: 429, code: "TOO_MANY_JOBS", detail: expect.stringContaining("already has 4 jobs waiting") } });

      const other = await r.api("POST", verifyPath(b), {});
      expect(other.body).toMatchObject({ waiting: false });
      await r.until(() => r.api("GET", `/v1/tenants/${b}/jobs/${other.body.job_id}`), (j) => j.body.status === "succeeded", "the other tenant's job");
      expect(stalled.asked()).toBe(2);

      stalled.release();
      const verified = await r.until(() => stalled.job(waiting[0]!), (j) => j.status !== "running", "the job that waited");
      expect(verified).toMatchObject({ status: "succeeded", waiting: false, result: { verification: "passed" } });
      for (const each of waiting) await r.until(() => stalled.job(each), (j) => j.status !== "running", "every job to end");
    } finally {
      stalled.release();
    }
  });

  it("leave the runs alone, and a run that waits for a job inside a tool call ends", async () => {
    const r = await rig(database, { concurrency: { perTenant: 1, total: 1 }, jobs: { perTenant: 1, total: 1, waiting: 4 } });
    const t = `acme-${unique()}`;
    await onboard(r, t);
    r.sim.intercept = async (call) => {
      if (call.tool !== "crm.contacts") return undefined;
      const job = await r.api("POST", verifyPath(t), {});
      await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${job.body.job_id}`), (j) => j.body.status === "succeeded", "the job the run waits for");
      return undefined;
    };
    expect(await runToEnd(r, t)).toMatchObject({ status: "completed" });
    r.sim.intercept = () => undefined;

    const stalled = await stall(r, t);
    try {
      await stalled.start();
      await r.until(async () => stalled.asked(), (n) => n === 1, "the job to reach the model");
      expect(await runToEnd(r, t)).toMatchObject({ status: "completed" });
    } finally {
      stalled.release();
    }
  });

  it("go on, and wait on, when the config changes, and never begin once the server stops", async () => {
    const r = await rig(database, { jobs: { perTenant: 1, total: 4, waiting: 4 } });
    const t = `acme-${unique()}`;
    await onboard(r, t);
    const stalled = await stall(r, t);
    const runs = await stalled.start();
    await r.until(async () => stalled.asked(), (n) => n === 1, "the job to reach the model");
    const waits = await r.api("POST", verifyPath(t), {});
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
    expect(await stalled.job(runs)).toMatchObject({ status: "running", waiting: false });
    expect(await stalled.job(waits)).toMatchObject({ status: "running", waiting: true });
    const close = r.platform.close.bind(r.platform);
    await close();
    r.platform.close = async () => undefined;
    stalled.release();

    const next = await Platform.open({ database: r.database, root: r.root, callback: null, provider: stubProvider([]) });
    try {
      const { store } = await next.tenant(t);
      expect(await store.getJob(waits.body.job_id)).toMatchObject({ status: "failed", error: { code: "STATE", message: expect.stringContaining("before this job began") } });
    } finally {
      await next.close();
    }
  });

  it("say that they run once they have a slot, and give it back when they cannot be stored", async () => {
    const r = await rig(database, { jobs: { perTenant: 1, total: 1, waiting: 4 } });
    const t = `acme-${unique()}`;
    await onboard(r, t);
    vi.spyOn(Store.prototype, "createJob").mockRejectedValueOnce(new Error("the database is away"));
    expect((await r.api("POST", verifyPath(t), {})).status).toBe(500);
    const stalled = await stall(r, t);
    try {
      expect((await stalled.start()).body).toMatchObject({ waiting: false });
      const second = await stalled.start();
      expect(second.body).toMatchObject({ waiting: true });
      stalled.release();
      await r.until(async () => stalled.asked(), (n) => n === 2, "the job that waited to begin");
    } finally {
      stalled.release();
    }

    const again = await stall(r, t);
    try {
      await again.start();
      await r.until(async () => again.asked(), (n) => n === 1, "the job to reach the model");
      const [waited, ends] = [await again.start(), vi.spyOn(Store.prototype, "finishJob")];
      // It keeps its slot at the same turn of the model, so there is time to look at it.
      let end!: () => void;
      const held = new Promise<void>((resolve) => (end = resolve));
      const answer = r.sim.answer;
      let turns = 0;
      r.sim.answer = async (envelope) => {
        turns++;
        await held;
        return answer(envelope);
      };
      again.release();
      try {
        await r.until(async () => turns, (n) => n === 1, "the job that waited to reach the model");
        expect(ends).toHaveBeenCalledTimes(1);
        expect(await again.job(waited)).toMatchObject({ status: "running", waiting: false });
      } finally {
        end();
      }
    } finally {
      again.release();
    }
  });

  it("asked for as the server stops are refused, not left in a line that nobody serves", async () => {
    const r = await rig(database, { jobs: { perTenant: 1, total: 1, waiting: 4 } });
    const t = `acme-${unique()}`;
    const project = await r.platform.tenant(t);
    (r.platform as unknown as { jobs: JobSlots }).jobs.take(t);
    let opened!: () => void;
    vi.spyOn(r.platform, "tenant").mockReturnValueOnce(new Promise((resolve) => (opened = () => resolve(project))));
    let never = 0;
    const late = r.platform.job(t, "verify", {}, async () => null, { never: async () => void never++ });
    const refused = expect(late).rejects.toThrow("shutting down");
    const close = r.platform.close.bind(r.platform);
    r.platform.close = async () => undefined;
    const closed = close();
    opened();
    await refused;
    await closed;
    expect(never).toBe(1);
  });

  it("are not left as running when the database was away as they ended", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    await onboard(r, t);
    vi.spyOn(Store.prototype, "finishJob").mockRejectedValueOnce(new Error("the database is away"));
    const job = await r.api("POST", verifyPath(t), {});
    await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${job.body.job_id}`), (j) => j.body.status === "succeeded", "the job to say how it ended", 10_000);
  });

  it("a job left waiting by a server that died is failed at the next start", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { store } = await r.platform.tenant(t);
    const id = await store.createJob("verify", {}, true);
    const next = await Platform.open({ database: r.database, root: r.root, callback: null, provider: stubProvider([]) });
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await next.tenant(t);
      expect(await store.getJob(id)).toMatchObject({ status: "failed", error: { message: expect.stringContaining("the server restarted") } });
    } finally {
      await next.close();
    }
  });

  it("that wait are gone with an erased tenant, and do not bring it back", async () => {
    const r = await rig(database, { jobs: { perTenant: 1, total: 4, waiting: 4 } });
    const t = `acme-${unique()}`;
    await onboard(r, t);
    const stalled = await stall(r, t);
    try {
      await stalled.start();
      await r.until(async () => stalled.asked(), (n) => n === 1, "the job to reach the model");
      expect((await r.api("POST", verifyPath(t), {})).body).toMatchObject({ waiting: true });
      expect((await r.api("DELETE", `/v1/tenants/${t}`)).status).toBe(200);
      stalled.release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await r.platform.tenantIds()).not.toContain(t);
    } finally {
      stalled.release();
    }
  });
});

describe("job slots", () => {
  /** Has begun, or is over. */
  const begun = (turns: Turn[]) => turns.map((turn) => !turn.waiting);

  it("one tenant's long line does not go before another tenant's only job", () => {
    const slots = new JobSlots({ perTenant: 1, total: 1, waiting: 10 });
    const a = Array.from({ length: 5 }, () => slots.take("a"));
    const b = slots.take("b");
    a[0]!.end();
    expect(begun([...a, b])).toEqual([true, false, false, false, false, true]);
    b.end();
    expect(begun(a)).toEqual([true, true, false, false, false]);
  });

  it("gives every slot back, however a job ends, and only once", async () => {
    const slots = new JobSlots({ perTenant: 2, total: 3, waiting: 10 });
    const first = Array.from({ length: 6 }, () => slots.take("a"));
    first[4]!.end();
    first[0]!.end();
    first[0]!.end();
    expect(first.map((turn) => turn.waiting)).toEqual([false, false, false, true, false, true]);
    await slots.drop("a", new Error("gone"));
    await expect(first[3]!.begun).rejects.toThrow("gone");
    await expect(first[5]!.begun).rejects.toThrow("gone");
    for (const turn of first) turn.end();
    const next = ["a", "a", "b", "b", "c"].map((tenant) => slots.take(tenant));
    expect(begun(next)).toEqual([true, true, true, false, false]);
  });

  it("a job that gives its slot up before it is over counts as waiting until it ends, and its second half is not refused", async () => {
    const slots = new JobSlots({ perTenant: 1, total: Infinity, waiting: 1 });
    const first = slots.take("a");
    first.park();
    expect(first.waiting).toBe(false);
    expect(() => slots.take("a")).toThrow(/already has 1 jobs waiting/);
    const always = slots.take("a", true);
    expect(always.waiting).toBe(false);
    always.end();
    first.end();
    expect(slots.take("a").waiting).toBe(false);
  });

  it("with no waiting allowed, a job begins in a free slot or is refused", () => {
    const slots = new JobSlots({ perTenant: 1, total: 4, waiting: 0 });
    expect(slots.take("a").waiting).toBe(false);
    expect(() => slots.take("a")).toThrow(/already has 0 jobs waiting/);
  });

  it("a thousand tenants with every place taken cost one more job nothing", () => {
    const slots = new JobSlots({ perTenant: 2, total: 16, waiting: 20 });
    const started = performance.now();
    for (let place = 0; place < 20; place++) for (let tenant = 0; tenant < 1_000; tenant++) slots.take(`t${tenant}`);
    // 20,000 jobs. When each one walked every line it took eight seconds.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("refuses past the bound for one tenant only, and never a job that could begin", () => {
    const slots = new JobSlots({ perTenant: 1, total: 2, waiting: 1 });
    slots.take("a");
    slots.take("a");
    expect(() => slots.take("a")).toThrow(/already has 1 jobs waiting/);
    expect(slots.take("b").waiting).toBe(false);
    expect(slots.take("c").waiting).toBe(true);
  });
});
