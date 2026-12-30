import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobSlots } from "../src/platform/jobs.js";
import { Platform } from "../src/platform/platform.js";
import { createPlatformServer } from "../src/platform/server.js";
import { startPlatformServer } from "../src/platform/start.js";
import { Store } from "../src/store.js";
import type { Json } from "../src/types.js";
import { DATABASES, stubProvider } from "./helpers.js";
import { heldDraft, KEY, rig, sameDraft, SECRET, stall, stallSend, unique, type Rig } from "./platform-rig.js";

// A person confirmed these writes. They go out once, or not at all, and until the first one leaves they can be taken back.

afterEach(() => void vi.restoreAllMocks());

const at = (base: string) => async (method: string, path: string, body?: Json) => {
  const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${KEY}`, connection: "close" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: (await response.json()) as any };
};

/** Ends the rig's server as a stop does, and says what the next one finds. */
async function afterRestart<T>(r: Rig, look: (store: Store) => Promise<T>, stop: () => Promise<void> = r.platform.close.bind(r.platform)): Promise<T> {
  r.platform.close = async () => undefined;
  await stop();
  const next = await Platform.open({ database: r.database, root: r.root, callback: null, provider: stubProvider([]) });
  try {
    return await look((await next.tenant([...r.sim.tenants.keys()][0]!)).store);
  } finally {
    await next.close();
  }
}

const HELD = { status: "held", outcome: null, journal: [], lease: null };
const ONE = { jobs: { perTenant: 1, total: 4, waiting: 4 } };

describe.each(DATABASES)("a confirmed send on %s", (database) => {
  const setUp = async (options: Parameters<typeof rig>[1] = ONE) => {
    const r = await rig(database, options);
    const t = `acme-${unique()}`;
    const { id, send } = await heldDraft(r, t);
    const path = `/v1/tenants/${t}/code-first/${id}`;
    return {
      r, t, id, send, path,
      draft: async () => (await r.api("GET", path)).body,
      ended: (job: { body: { job_id: string } }) => r.until(async () => (await r.api("GET", `/v1/tenants/${t}/jobs/${job.body.job_id}`)).body, (j) => j.status !== "running", "the send"),
      rows: () => r.sim.tenant(t).rows.length,
    };
  };

  it("can be refused while it waits, and then nothing goes out. Once it writes, it cannot", async () => {
    const { r, t, id, send, path, draft, ended, rows } = await setUp({ ...ONE, sendLeaseMs: 900 });
    const first = await stallSend(r, t, id);
    try {
      const sending = await send({ by: "Ada" });
      expect(sending.body).toMatchObject({ waiting: true });
      // Its lease has been renewed meanwhile, twice.
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(await r.api("POST", `/v1/tenants/${t}/code-first/${first.id}/refuse`, { by: "Ada" })).toMatchObject({ status: 409, body: { detail: expect.stringContaining("is sending, not held") } });
      expect(await r.api("POST", `${path}/refuse`, { by: "Ada" })).toMatchObject({ status: 200, body: { status: "refused", outcome: { by: "Ada" } } });
      expect((await send({ by: "Ada" })).status).toBe(409);
      first.release();
      expect(await ended(sending)).toMatchObject({ status: "failed", error: { code: "STATE", message: expect.stringContaining("Nothing was sent") } });
      expect(await ended(first.sending)).toMatchObject({ status: "succeeded" });
      expect(await draft()).toMatchObject({ status: "refused", outcome: { by: "Ada" }, journal: [] });
      expect(rows()).toBe(2);
    } finally {
      first.release();
    }
  });

  it("can be refused through another server on the same database", async () => {
    const { r, t, id, send, path, draft, ended, rows } = await setUp();
    const first = await stallSend(r, t, id);
    const second = await Platform.open({ database: r.database, root: r.root, callback: null, provider: stubProvider([]) });
    const server = createPlatformServer(second, { apiKey: KEY });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const sending = await send({ by: "Ada" });
      const other = at(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      expect(await other("POST", `${path}/refuse`, { by: "Ada" })).toMatchObject({ status: 200, body: { status: "refused" } });
      first.release();
      // The second server's start marked the first one's jobs as failed, so the draft and the sheet say what happened.
      await r.until(async () => rows(), (n) => n === 2, "the first send");
      await ended(sending);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(rows()).toBe(2);
      expect(await draft()).toMatchObject({ status: "refused" });
    } finally {
      first.release();
      await new Promise((resolve) => server.close(resolve));
      await second.close();
    }
  });

  it("is refused or sent, never both, when the refusal comes as its slot does", async () => {
    const { r, t, id, ended } = await setUp({ jobs: { perTenant: 4, total: 4, waiting: 20 } });
    for (let round = 0; round < 6; round++) {
      const { id: draft, send } = await sameDraft(r, t, id);
      const before = r.sim.tenant(t).rows.length;
      const [sending, refused] = await Promise.all([
        send({ by: "Ada" }),
        new Promise((resolve) => setTimeout(resolve, round * 3)).then(() => r.api("POST", `/v1/tenants/${t}/code-first/${draft}/refuse`, { by: "Ada" })),
      ]);
      if (sending.status === 202) await ended(sending);
      const sent = r.sim.tenant(t).rows.length - before;
      expect({ refused: refused.status, sent }).toEqual(refused.status === 200 ? { refused: 200, sent: 0 } : { refused: 409, sent: 2 });
    }
  });

  it("waits past its lease and goes out once, under the config of the moment it begins, and one too many leaves its draft held", async () => {
    const { r, t, id, send, draft, ended, rows } = await setUp({ jobs: { perTenant: 1, total: 4, waiting: 1 }, sendLeaseMs: 3_000 });
    const denied = await sameDraft(r, t, id);
    const first = await stallSend(r, t, id);
    try {
      const sending = await send({ by: "Ada" });
      expect(sending).toMatchObject({ status: 202, body: { waiting: true } });
      expect((await send({ by: "Grace" })).status).toBe(409);
      expect(await denied.send({ by: "Ada" })).toMatchObject({ status: 429, body: { code: "TOO_MANY_JOBS" } });
      expect((await r.api("GET", `/v1/tenants/${t}/code-first/${denied.id}`)).body).toMatchObject({ status: "held", outcome: null });
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      expect(await draft()).toMatchObject({ status: "sending" });
      expect(rows()).toBe(0);
      first.release();
      expect(await ended(sending)).toMatchObject({ status: "succeeded" });
      expect(await draft()).toMatchObject({ status: "sent" });
      expect(rows()).toBe(4);
    } finally {
      first.release();
    }

    const second = await stallSend(r, t, id);
    try {
      const sending = await denied.send({ by: "Ada" });
      expect(sending.body).toMatchObject({ waiting: true });
      expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "sheet.*", effect: "deny" }] }, llm: "callback" })).status).toBe(200);
      second.release();
      expect(await ended(sending)).toMatchObject({ status: "failed", error: { code: "POLICY_DENIED" } });
      expect(await ended(second.sending)).toMatchObject({ status: "succeeded" });
      expect(rows()).toBe(6);
    } finally {
      second.release();
    }
  });

  it("goes out though every slot for jobs is taken, by other tenants or its own, and is verified in its turn", async () => {
    const { r, t, id, send, draft, ended, rows } = await setUp({ jobs: { perTenant: 1, total: 1, waiting: 1 } });
    const next = await sameDraft(r, t, id);
    const mallory = `mallory-${unique()}`;
    const others = await stall(r, mallory);
    const own = await stall(r, t);
    try {
      await others.start();
      await r.until(async () => others.asked(), (n) => n === 1, "the other tenant's job to take the only slot");
      expect((await own.start()).body).toMatchObject({ waiting: true });
      const sending = await send({ by: "Ada" });
      expect(sending.body).toMatchObject({ waiting: false });
      await r.until(draft, (d) => d.status === "sent", "the writes to go out", 5_000);
      expect(rows()).toBe(2);
      // Its verification runs modules, so that waits like any other job, and the tenant cannot pile such sends up.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await r.api("GET", `/v1/tenants/${t}/jobs/${sending.body.job_id}`)).body).toMatchObject({ status: "running", waiting: false });
      expect(await next.send({ by: "Ada" })).toMatchObject({ status: 429, body: { code: "TOO_MANY_JOBS" } });
      others.release();
      own.release();
      expect(await ended(sending)).toMatchObject({ status: "succeeded", result: { verification: "passed" } });
    } finally {
      others.release();
      own.release();
    }
  });

  it("does not wait for another tenant's sends, whatever the total of jobs", async () => {
    const { r, t, id, ended } = await setUp({ jobs: { perTenant: 1, total: 1, waiting: 4 } });
    const other = `other-${unique()}`;
    const theirs = await heldDraft(r, other);
    const first = await stallSend(r, t, id);
    try {
      const sending = await theirs.send({ by: "Lin" });
      expect(sending.body).toMatchObject({ waiting: false });
      await r.until(async () => r.sim.tenant(other).rows.length, (n) => n === 2, "the other tenant's writes to go out", 5_000);
      first.release();
      expect(await ended(first.sending)).toMatchObject({ status: "succeeded" });
      expect((await theirs.job(sending.body.job_id)).body).toMatchObject({ status: "succeeded" });
    } finally {
      first.release();
    }
  });

  it("keeps its recording when the server stops after the writes and before the verification", async () => {
    const { r, t, id, send, draft } = await setUp({ jobs: { perTenant: 1, total: 1, waiting: 4 } });
    const own = await stall(r, t);
    await own.start();
    await r.until(async () => own.asked(), (n) => n === 1, "the job to reach the model");
    const sending = await send({ by: "Ada" });
    await r.until(draft, (d) => d.status === "sent", "the writes to go out", 5_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await afterRestart(r, async (store) => {
      own.release();
      const sent = await store.getDraft(id);
      const recording = (sent!.outcome as { trace_id: string }).trace_id;
      expect(await store.getJob(sending.body.job_id)).toMatchObject({ status: "failed", error: { message: expect.stringContaining(`the writes went out, and recording ${recording} has them`) } });
      expect((await store.getTrace(recording))?.calls).toHaveLength(3);
    });
  });

  it("is held again when the server stops as its job is being stored", async () => {
    const { r, t, id, send } = await setUp();
    const first = await stallSend(r, t, id);
    const createJob = Store.prototype.createJob;
    let storing = 0;
    vi.spyOn(Store.prototype, "createJob").mockImplementation(async function (this: Store, ...args) {
      storing++;
      const job = await createJob.apply(this, args);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return job;
    });
    const answer = send({ by: "Ada" }).catch(() => null);
    await r.until(async () => storing, (n) => n === 1, "the send to be stored");
    expect(await afterRestart(r, (store) => store.getDraft(id))).toMatchObject(HELD);
    first.release();
    await answer;
  });

  it("is held again when the server stops while it waits", async () => {
    const { r, t, id, send } = await setUp();
    const first = await stallSend(r, t, id);
    const sending = await send({ by: "Ada" });
    expect(sending.body).toMatchObject({ waiting: true });
    await afterRestart(r, async (store) => {
      expect(await store.getDraft(id)).toMatchObject(HELD);
      expect(await store.getJob(sending.body.job_id)).toMatchObject({ status: "failed", error: { message: expect.stringContaining("before this job began") } });
    });
    first.release();
    // The one call is the first send's.
    expect(r.sim.calls.filter((call) => call.tool === "sheet.append")).toHaveLength(1);
  });

  it("is held again when the server stops in the moment its slot comes", async () => {
    const { r, t, id, send, rows } = await setUp();
    const turn = (r.platform as unknown as { sends: JobSlots }).sends.take(t);
    const sending = await send({ by: "Ada" });
    expect(sending.body).toMatchObject({ waiting: true });
    const close = r.platform.close.bind(r.platform);
    await afterRestart(r, async (store) => {
      expect(await store.getDraft(id)).toMatchObject(HELD);
      expect(await store.getJob(sending.body.job_id)).toMatchObject({ status: "failed" });
    }, async () => {
      turn.end();
      await close();
    });
    expect(rows()).toBe(0);
  });

  it("is held again when the database is away as it begins", async () => {
    const { r, t, id, send, draft, ended, rows } = await setUp();
    const turn = (r.platform as unknown as { sends: JobSlots }).sends.take(t);
    const sending = await send({ by: "Ada" });
    vi.spyOn(Store.prototype, "changeDraft").mockRejectedValueOnce(new Error("the database is away"));
    turn.end();
    expect(await ended(sending)).toMatchObject({ status: "failed", error: { message: expect.stringContaining("the database is away") } });
    expect(await draft()).toMatchObject({ id, status: "held", outcome: null });
    expect(rows()).toBe(0);
  });

  it("is held again when the server stops while a request hangs", async () => {
    const { r, t, id } = await setUp();
    await r.platform.close();
    r.platform.close = async () => undefined;
    const callback = `http://127.0.0.1:${((r.sim as unknown as { server: { address(): AddressInfo } }).server.address()).port}/byrote`;
    const started = await startPlatformServer({
      port: 0, root: r.root,
      env: { BYROTE_API_KEY: KEY, BYROTE_DATABASE_URL: r.database, BYROTE_CALLBACK_URL: callback, BYROTE_CALLBACK_SECRETS: SECRET, BYROTE_JOBS_PER_TENANT: "1" },
    });
    const here: Rig = { ...r, platform: started.platform, api: at(`http://127.0.0.1:${started.port}`) };
    const first = await stallSend(here, t, id);
    expect((await here.api("POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" })).body).toMatchObject({ waiting: true });
    // Anyone who reaches the port can do this: a hook's body is read before its signature is checked.
    const slow = connect(started.port, "127.0.0.1");
    slow.on("error", () => undefined);
    await new Promise((resolve) => slow.once("connect", resolve));
    slow.write(`POST /v1/hooks/${t}/contacts-code HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{"a":`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      const stopped = started.close().then(() => "stopped");
      expect(await Promise.race([stopped, new Promise((resolve) => setTimeout(() => resolve("still open"), 5_000))])).toBe("stopped");
    } finally {
      slow.destroy();
      first.release();
    }
    expect(await afterRestart(r, (store) => store.getDraft(id))).toMatchObject(HELD);
  });

  it("whose sender was taken as dead while it waited sends nothing, and the draft can be sent again", async () => {
    const { r, t, id, send, draft, ended } = await setUp();
    const first = await stallSend(r, t, id);
    try {
      const lost = await send({ by: "Ada" });
      // As another server would, once the leases of this one have run out. The first send had begun, so its draft fails.
      await (await r.platform.tenant(t)).store.expireSending(Date.now() + 120_000, () => ({ error: "expired" }));
      expect(await draft()).toMatchObject({ status: "held", outcome: null });
      const again = await send({ by: "Grace" });
      expect(again).toMatchObject({ status: 202, body: { waiting: true } });
      first.release();
      expect(await ended(lost)).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Nothing was sent") } });
      expect(await ended(again)).toMatchObject({ status: "succeeded" });
      expect(await draft()).toMatchObject({ id, status: "sent", outcome: { by: "Grace" } });
      expect(await ended(first.sending)).toMatchObject({ status: "failed" });
      expect((await r.api("GET", `/v1/tenants/${t}/code-first/${first.id}`)).body).toMatchObject({ status: "failed", journal: [{ n: 0 }] });
      expect(r.sim.calls.filter((call) => call.tool === "sheet.append")).toHaveLength(3);
    } finally {
      first.release();
    }
  });
});
