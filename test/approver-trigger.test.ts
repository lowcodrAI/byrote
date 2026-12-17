import { describe, expect, it } from "vitest";
import { DATABASES } from "./helpers.js";
import { heldDraft, rig, unique } from "./platform-rig.js";

const CRON = { type: "cron", schedule: "* * * * *" } as const;

describe.each(DATABASES)("a trigger sent with a draft, on %s", (database) => {
  it("is refused from the approver key, which decides and does not configure", async () => {
    const approver = "test-approver-key-0123456789";
    const r = await rig(database, { approverKey: approver });
    const t = `acme-${unique()}`;
    const { id, job, send } = await heldDraft(r, t);

    const refused = await send({ by: "Ada", trigger: CRON }, approver);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: "FORBIDDEN", detail: expect.stringContaining("the approver key cannot set a trigger") });
    // Refused before the draft was claimed: nothing left, and it can still be sent.
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`, undefined, approver)).body).toMatchObject({ status: "held" });
    expect(r.sim.tenant(t).rows).toHaveLength(0);

    const sending = await send({ by: "Ada" }, approver);
    expect(sending.status).toBe(202);
    const sent = (await job(sending.body.job_id, approver)).body;
    expect(sent, JSON.stringify(sent.error)).toMatchObject({ status: "succeeded", result: { draft_id: id, version: 1 } });
    expect((await r.api("GET", `/v1/tenants/${t}/workflows/contacts-code/trigger`)).body).toEqual({ trigger: { type: "manual" }, source: "version" });
  });

  it("is still taken from the API key, when the server has no approver key", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { job, send } = await heldDraft(r, t);
    const sending = await send({ by: "Ada", trigger: CRON });
    expect(sending.status).toBe(202);
    const sent = (await job(sending.body.job_id)).body;
    expect(sent, JSON.stringify(sent.error)).toMatchObject({ status: "succeeded" });
    expect((await r.api("GET", `/v1/tenants/${t}/workflows/contacts-code/trigger`)).body).toEqual({ trigger: CRON, source: "version" });
  });
});
