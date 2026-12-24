import { describe, expect, it } from "vitest";
import { Worker } from "./api.js";
import { activate, open } from "./helpers.js";
import { heldDraft, onboard, rig, unique } from "./platform-rig.js";
import { MAX_POLL_SECONDS, triggerProblem } from "../src/triggers/check.js";
import type { Json } from "../src/types.js";

const POLL = { type: "poll", tool: "crm.contacts", idPath: "id" };
// Each of these, armed as it is, either polls every millisecond or stops the worker from arming anything.
const UNARMABLE: Json[] = [
  POLL,
  { ...POLL, everySeconds: 3_000_000 },
  { ...POLL, everySeconds: 0.5 },
  { type: "cron", schedule: "0 7 * * *", catchUp: "no" },
  { ...POLL, everySeconds: 60, skipExisting: "yes" },
  { type: "cron", schedule: "not a schedule" },
  { type: "cron", schedule: "0 7 * * *", timezone: "Mars/Olympus" },
  { type: "nonsense" },
];

describe("a trigger that cannot be armed", () => {
  it("is told apart from one that can", () => {
    for (const fine of [
      { type: "manual" }, { type: "webhook", path: "/orders", secretEnv: "HOOK_SECRET" },
      { type: "cron", schedule: "0 7 * * *" }, { type: "cron", schedule: "* * * * * *", timezone: "Europe/Paris" },
      { ...POLL, everySeconds: 1 }, { ...POLL, everySeconds: MAX_POLL_SECONDS, itemsPath: "items", args: { status: "new" } },
    ]) expect(triggerProblem(fine), JSON.stringify(fine)).toBeNull();
    for (const bad of [...UNARMABLE, null, "cron", [], { ...POLL, everySeconds: "60" }, { ...POLL, everySeconds: 0 }, { ...POLL, everySeconds: MAX_POLL_SECONDS + 1 }, { type: "poll", everySeconds: 60 }, { type: "cron" }, { type: "cron", schedule: "0 7 * * *", timezone: 2 }]) {
      expect(triggerProblem(bad), JSON.stringify(bad)).toEqual(expect.any(String));
    }
  });

  it("is refused when a draft is sent and when a version is compiled, before anything is sent or stored", async () => {
    const r = await rig("sqlite");
    const [t, other] = [`acme-${unique()}`, `globex-${unique()}`];
    const { id, job, send } = await heldDraft(r, t);
    await onboard(r, other);
    const traceId = (await (await r.platform.tenant(other)).version("contacts-to-sheet")).traceId;
    for (const trigger of UNARMABLE) {
      const sent = await send({ by: "Ada", trigger });
      expect(sent, JSON.stringify(trigger)).toMatchObject({ status: 422, body: { code: "INPUT_INVALID", detail: expect.stringContaining("the trigger ") } });
      const compiled = await r.api("POST", `/v1/tenants/${other}/workflows/contacts-to-sheet/compile`, { trace_id: traceId, trigger });
      expect(compiled, JSON.stringify(trigger)).toMatchObject({ status: 422, body: { code: "INPUT_INVALID" } });
      const set = await r.api("PUT", `/v1/tenants/${other}/workflows/contacts-to-sheet/trigger`, trigger);
      expect(set.status, JSON.stringify(trigger)).toBe(422);
      const configured = await r.api("PUT", `/v1/tenants/${other}/config`, { triggers: { "contacts-to-sheet": trigger } });
      expect(configured, JSON.stringify(trigger)).toMatchObject({ status: 422, body: { code: "CONFIG" } });
    }
    // Nothing was claimed or sent on the way, and the version of the other tenant is still the only one.
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`)).body).toMatchObject({ status: "held" });
    expect(r.sim.tenant(t).rows).toHaveLength(0);
    expect((await r.api("GET", `/v1/tenants/${other}/workflows/contacts-to-sheet/trigger`)).body).toEqual({ trigger: { type: "manual" }, source: "version" });

    const fine = { ...POLL, everySeconds: 3600 };
    const sending = await send({ by: "Ada", trigger: fine });
    expect(sending.status).toBe(202);
    expect((await job(sending.body.job_id)).body).toMatchObject({ status: "succeeded" });
    expect((await r.api("GET", `/v1/tenants/${t}/workflows/contacts-code/trigger`)).body).toEqual({ trigger: fine, source: "version" });
  });

  it("is refused by the library before the model is asked", async () => {
    const bench = await open();
    try {
      for (const trigger of UNARMABLE) {
        await expect(bench.project.compile(bench.trace.id, { trigger: trigger as never }), JSON.stringify(trigger)).rejects.toMatchObject({ code: "INPUT_INVALID" });
      }
      expect(await bench.project.store.latestVersion(bench.trace.name)).toBeNull();
    } finally {
      await bench.project.close();
    }
  });

  // A version keeps its envelope for good: one stored before triggers were checked is still there after an upgrade.
  it.each([
    [{ type: "poll", tool: "shop.list", itemsPath: "items", idPath: "id" }],
    [{ type: "poll", tool: "shop.list", itemsPath: "items", idPath: "id", everySeconds: 3_000_000 }],
    [{ type: "cron", schedule: "not a schedule" }],
  ])("is left unarmed when a stored version holds it, %j, and the worker says so and arms the rest", async (trigger) => {
    const bench = await open();
    const events: { type: string; workflow?: string; message?: string }[] = [];
    await activate(bench, undefined, { trigger: trigger as never, workflow: "a-broken" });
    await activate(bench, undefined, { trigger: { type: "poll", tool: "shop.list", itemsPath: "items", idPath: "id", everySeconds: 3600 }, workflow: "b-sound" });
    bench.world.sent.length = 0;
    const worker = new Worker({ store: bench.project.store, runtime: await bench.project.runtime(), transport: await bench.project.tools(), config: bench.project.config, onEvent: (event) => events.push(event) });
    try {
      await worker.start();
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(events).toContainEqual(expect.objectContaining({ type: "error", workflow: "a-broken", message: expect.stringContaining("the trigger is not armed") }));
      // The sound workflow polled once, at start. The broken one never did: armed, it would have polled hundreds of times by now.
      expect(bench.world.sent.filter((call) => call.tool === "shop.list")).toHaveLength(1);
    } finally {
      await worker.stop();
      await bench.project.close();
    }
  });
});
