import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { SCHEMA } from "../src/db/schema.js";
import { postCallback } from "../src/mcp/transport.js";
import { sign, signHook } from "../src/triggers/webhook.js";
import type { Json } from "../src/types.js";
import { DATABASES } from "./helpers.js";
import { onboard, rig, runToEnd, SECRET, unique } from "./platform-rig.js";
import { CONTACTS_TO_SHEET } from "./sim-platform.js";

describe.each(DATABASES)("one server, many tenants, on %s", (database) => {
  it("keeps each tenant's ids out of the other's reach, as 404s", async () => {
    const r = await rig(database);
    const [a, b] = [`acme-${unique()}`, `globex-${unique()}`];
    await onboard(r, a);
    await onboard(r, b);
    const run = await runToEnd(r, a);
    expect(run).toMatchObject({ status: "completed", output: { rows: 2 } });
    const [approval] = (await r.api("GET", `/v1/tenants/${a}/approvals`)).body.items;
    const versions = (await r.api("GET", `/v1/tenants/${a}/workflows/contacts-to-sheet/versions/1`)).body;

    for (const path of [`/runs/${run.id}`, `/runs/${run.id}/timeline`, `/approvals/${approval.id}`, `/traces/${versions.trace_id}`]) {
      const seen = await r.api("GET", `/v1/tenants/${b}${path}`);
      expect(seen.status, path).toBe(404);
      expect(seen.body.code, path).toBe("NOT_FOUND");
    }
    expect((await r.api("POST", `/v1/tenants/${b}/approvals/${approval.id}/decide`, { approved: false, by: "Mallory" })).status).toBe(404);
    expect((await r.api("POST", `/v1/tenants/${b}/runs/${run.id}/resume`, {})).status).toBe(404);
    expect((await r.api("GET", `/v1/tenants/${b}/runs`)).body.items).toEqual([]);
    expect((await r.api("GET", `/v1/tenants/${a}/runs`, undefined, "wrong-key")).status).toBe(401);
    expect((await r.api("GET", `/v1/tenants/a%2Fb/runs`)).status).toBe(404);
  });

  it("dispatches each run to its tenant, with that tenant's credentials and the run's actor", async () => {
    const r = await rig(database);
    const [a, b] = [`acme-${unique()}`, `globex-${unique()}`];
    await onboard(r, a);
    await onboard(r, b);
    const [runA, runB] = await Promise.all([runToEnd(r, a, { actor: "u_ada" }), runToEnd(r, b, { actor: "u_bob" })]);
    expect(runA).toMatchObject({ status: "completed", actor: "u_ada" });
    expect(runB).toMatchObject({ status: "completed", actor: "u_bob" });

    expect(r.sim.tenant(a).rows).toEqual([{ name: `Ada of ${a}` }, { name: `Grace of ${a}` }]);
    expect(r.sim.tenant(b).rows).toEqual([{ name: `Ada of ${b}` }, { name: `Grace of ${b}` }]);
    for (const call of r.sim.calls) {
      expect(call.token).toBe(`token-of-${call.tenant}`);
      expect(call.actor).toBe(call.tenant === a ? "u_ada" : "u_bob");
    }
    const keys = r.sim.calls.filter((call) => call.tool === "sheet.append").map((call) => call.key);
    expect(new Set(keys).size).toBe(4);

    await r.platform.deliver();
    const completed = r.sim.events.filter((event: any) => event.event === "run.completed");
    expect(completed).toEqual(expect.arrayContaining([
      expect.objectContaining({ tenant: a, run_id: runA.id, actor: "u_ada", output: { rows: 2 } }),
      expect.objectContaining({ tenant: b, run_id: runB.id, actor: "u_bob" }),
    ]));
  });

  it("fails a run for a lost connection with TOOL_AUTH, and resumes it once the user reconnects", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    await onboard(r, t);
    let limited = false;
    r.sim.intercept = (call) => {
      if (call.tool === "sheet.append" && !limited) {
        limited = true;
        return { error: { message: "slow down", code: "rate_limited", retry_after_s: 0 } };
      }
      return undefined;
    };
    r.sim.tenant(t).disconnected.add("u_ada");
    const failed = await runToEnd(r, t, { actor: "u_ada" });
    expect(failed).toMatchObject({ status: "failed", error: { code: "TOOL_AUTH" } });
    await r.platform.deliver();
    expect(r.sim.events).toEqual(expect.arrayContaining([expect.objectContaining({ event: "run.failed", run_id: failed.id, actor: "u_ada" })]));

    r.sim.tenant(t).disconnected.delete("u_ada");
    expect((await r.api("POST", `/v1/tenants/${t}/runs/${failed.id}/resume`, {})).status).toBe(202);
    const resumed = await r.until(() => r.api("GET", `/v1/tenants/${t}/runs/${failed.id}`), (run) => run.body.status === "completed", "the resumed run");
    expect(resumed.body.output).toEqual({ rows: 2 });
    // The rate-limited call was made again with the same delivery id; nothing was written twice.
    expect(r.sim.tenant(t).rows).toHaveLength(2);
    const appends = r.sim.calls.filter((call) => call.tool === "sheet.append");
    expect(appends[0]!.delivery).toBe(appends[1]!.delivery);
  });

  it("lets a script make a write again when the platform says that it had no effect, and asks nobody", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    await onboard(r, t, "contacts-to-sheet", CONTACTS_TO_SHEET.replace(/await tools\.sheet\.append\((.*?)\);/, "await tools.sheet.append($1).catch(() => tools.sheet.append($1));"));
    let full = true;
    r.sim.intercept = (call) => {
      if (call.tool !== "sheet.append" || !full) return undefined;
      full = false;
      return { error: { message: "the sheet is full" } };
    };
    const run = await runToEnd(r, t, {});
    expect(run).toMatchObject({ status: "completed", output: { rows: 2 } });
    expect(r.sim.tenant(t).rows).toHaveLength(2);
    expect(r.sim.calls.filter((call) => call.tool === "sheet.append")).toHaveLength(3);
    const { steps } = (await r.api("GET", `/v1/tenants/${t}/runs/${run.id}/timeline`)).body;
    expect(steps[1].error).toMatchObject({ code: "TOOL_ERROR", notMade: "source" });
  });

  it("runs llm() and agent() on the platform's model through llm.complete, and the agent's calls through the journal", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const source = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools, llm, agent }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  const { greeting } = await llm({
    name: "greet", task: "Write a one-line greeting.", input: { name: contacts[0].name },
    schema: { type: "object", properties: { greeting: { type: "string" } }, required: ["greeting"], additionalProperties: false } as const,
  });
  await tools.sheet.append({ name: greeting });
  await agent({ name: "check", task: "Count the contacts", context: { greeting } });
  return { greeting };
}
`;
    await onboard(r, t, "greet", source, { llm: "callback" }, [`Hello Ada of ${t}`]);
    const started = await r.api("POST", `/v1/tenants/${t}/workflows/greet/runs`, { actor: "u_ada" });
    const run = (await r.until(() => r.api("GET", `/v1/tenants/${t}/runs/${started.body.id}`), (found) => ["completed", "failed"].includes(found.body.status), "the run")).body;
    expect(run).toMatchObject({ status: "completed", output: { greeting: `Hello Ada of ${t}` } });
    const purposes = r.sim.completions.filter((envelope) => envelope.tenant === t).map((envelope) => envelope.purpose);
    expect(purposes).toEqual(expect.arrayContaining(["step", "agent"]));
    // The agent's call went through the callback too, as this run's, with its actor.
    const reads = r.sim.calls.filter((call) => call.tenant === t && call.tool === "crm.contacts" && call.actor === "u_ada");
    expect(reads.length, JSON.stringify(r.sim.calls.filter((call) => call.tenant === t))).toBe(2);
    expect(r.sim.tenant(t).rows).toEqual([{ name: `Hello Ada of ${t}` }]);
    const timeline = (await r.api("GET", `/v1/tenants/${t}/runs/${run.id}/timeline`)).body;
    expect(timeline.steps.map((step: { kind: string }) => step.kind)).toEqual(expect.arrayContaining(["llm", "agent"]));
  });

  it("fires a cron trigger for each tenant", async () => {
    const r = await rig(database);
    const tenants = [`acme-${unique()}`, `globex-${unique()}`];
    for (const t of tenants) {
      await onboard(r, t);
      expect((await r.api("PUT", `/v1/tenants/${t}/workflows/contacts-to-sheet/trigger`, { type: "cron", schedule: "* * * * * *" })).status).toBe(200);
    }
    await r.platform.startWorkers();
    for (const t of tenants) {
      const runs = await r.until(() => r.api("GET", `/v1/tenants/${t}/runs`), (list) => list.body.items.some((run: any) => run.trigger === "cron" && run.status === "completed"), `a cron run for ${t}`);
      expect(runs.body.items.every((run: any) => run.workflow === "contacts-to-sheet")).toBe(true);
      expect((await r.api("DELETE", `/v1/tenants/${t}/workflows/contacts-to-sheet/trigger`)).status).toBe(204);
    }
  });

  it("refuses a bad signature both ways", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    await onboard(r, t);
    // byrote to the platform: a delivery signed with another secret is refused, and nothing runs.
    const forged = await postCallback({ url: (await r.platform.callback())!.url, secrets: ["not-the-shared-secret-000"] }, { type: "tool.call", tenant: t, tool: "mail.send", args: { to: "x", text: "y" } });
    expect(forged.status).toBe(401);
    expect(r.sim.calls).toEqual([]);

    // The platform to byrote: a webhook trigger checks the signature and the timestamp.
    expect((await r.api("PUT", `/v1/tenants/${t}/workflows/contacts-to-sheet/trigger`, { type: "webhook" })).status).toBe(200);
    const hook = `/v1/hooks/${t}/contacts-to-sheet`;
    const base = `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`;
    const post = (body: string, signature: string) => fetch(`${base}${hook}`, { method: "POST", headers: { "byrote-signature": signature, "content-type": "application/json" }, body });
    const body = JSON.stringify({});
    const signed = (secret: string, now?: number) => signHook(secret, { tenant: t, workflow: "contacts-to-sheet" }, body, now);
    expect((await post(body, signed("not-the-shared-secret-000"))).status).toBe(401);
    expect((await post(body, signed(SECRET, Date.now() - 6 * 60_000))).status).toBe(401);
    expect((await post(`{"x":1}`, signed(SECRET))).status).toBe(401);
    // The Python SDK's sign_hook pins these same values.
    expect(signHook("s".repeat(20), { tenant: "acme", workflow: "orders.sync", delivery: "dlv_1" }, '{"id":1}', 1797000000000)).toBe("t=1797000000,v1=68cbeb0180a81e28b21af76dd69aee06f6c0c4881793be3f8c3b4e07231ca655");
    // A signature over the body alone, as 0.2.0 checked it, names no hook and is refused.
    expect((await post(body, sign(SECRET, body))).status).toBe(401);
    const accepted = await post(body, signed(SECRET));
    expect(accepted.status).toBe(202);
    const { run_id: runId } = (await accepted.json()) as { run_id: string };
    expect((await r.until(() => r.api("GET", `/v1/tenants/${t}/runs/${runId}`), (run) => run.body.status === "completed", "the webhook run")).body.trigger).toBe("webhook");
  });

  it("a signed hook delivery starts one run on the one hook it was signed for, however it is replayed", async () => {
    const r = await rig(database);
    const [a, b] = [`acme-${unique()}`, `globex-${unique()}`];
    for (const tenant of [a, b]) {
      await onboard(r, tenant);
      expect((await r.api("PUT", `/v1/tenants/${tenant}/workflows/contacts-to-sheet/trigger`, { type: "webhook" })).status).toBe(200);
    }
    const base = `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`;
    const post = async (tenant: string, workflow: string, signature: string, delivery?: string) => {
      const response = await fetch(`${base}/v1/hooks/${tenant}/${workflow}`, {
        method: "POST", body: "{}", headers: { "byrote-signature": signature, "content-type": "application/json", ...(delivery ? { "byrote-delivery": delivery } : {}) },
      });
      return { status: response.status, run: response.ok ? ((await response.json()) as { run_id: string }).run_id : null };
    };
    const runs = async (tenant: string) => (await r.api("GET", `/v1/tenants/${tenant}/runs`)).body.items.length as number;
    const [before, others] = [await runs(a), await runs(b)];

    // With a delivery id: the id is signed, so it cannot be changed to start a second run, and a re-signed retry is the same run.
    const signature = signHook(SECRET, { tenant: a, workflow: "contacts-to-sheet", delivery: "dlv_1" }, "{}");
    const first = await post(a, "contacts-to-sheet", signature, "dlv_1");
    expect(first.status).toBe(202);
    expect(await post(a, "contacts-to-sheet", signature, "dlv_1")).toEqual(first);
    expect((await post(a, "contacts-to-sheet", signature, "dlv_2")).status).toBe(401);
    expect((await post(a, "contacts-to-sheet", signature)).status).toBe(401);
    const retried = signHook(SECRET, { tenant: a, workflow: "contacts-to-sheet", delivery: "dlv_1" }, "{}", Date.now() + 2_000);
    expect(await post(a, "contacts-to-sheet", retried, "dlv_1")).toEqual(first);

    // Another tenant's hook, or another workflow's, does not take it.
    expect((await post(b, "contacts-to-sheet", signature, "dlv_1")).status).toBe(401);
    expect((await post(a, "other-workflow", signature, "dlv_1")).status).toBe(401);

    // Without a delivery id, the signature dedupes: the same request twice is one run.
    const bare = signHook(SECRET, { tenant: a, workflow: "contacts-to-sheet" }, "{}");
    const once = await post(a, "contacts-to-sheet", bare);
    expect(once.status).toBe(202);
    expect(await post(a, "contacts-to-sheet", bare)).toEqual(once);
    expect((await post(a, "contacts-to-sheet", bare, "dlv_3")).status).toBe(401);

    expect(await runs(a)).toBe(before + 2);
    expect(await runs(b)).toBe(others);
  });

  it("refuses a recorded call the tenant's catalog does not have, and a body that is too large", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    const { body } = await r.api("POST", `/v1/tenants/${t}/recordings`, { name: "made-up" });
    const refused = await r.api("POST", `/v1/tenants/${t}/recordings/${body.id}/calls`, { tool: "shell.exec", args: { cmd: "ls" }, output: "" });
    expect(refused).toMatchObject({ status: 422, body: { code: "RECORDING_REFUSED" } });
    const after = await r.api("POST", `/v1/tenants/${t}/recordings/${body.id}/calls`, { tool: "crm.contacts", args: {}, output: { contacts: [] } });
    expect(after.body.code).toBe("RECORDING_REFUSED");
    const large = await r.api("PUT", `/v1/tenants/${t}/config`, { note: "x".repeat(1024 * 1024 + 1) } as Json);
    expect(large).toMatchObject({ status: 413, body: { code: "TOO_LARGE" } });
  });

  it("lets an agent finish a tenant's drifted run when the tenant opts in, and says so in the run and its events", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    await onboard(r, t, "contacts-to-sheet", undefined, { on_failure: { "*": "fail", "contacts-to-sheet": "agent" }, llm: "callback" });
    // The CRM changed its answer: the compiled script no longer recognises it.
    r.sim.tenant(t).contacts = [{ fullName: "Ada" } as never];
    const started = await r.api("POST", `/v1/tenants/${t}/workflows/contacts-to-sheet/runs`, { actor: "u_ada" });
    const run = (await r.until(() => r.api("GET", `/v1/tenants/${t}/runs/${started.body.id}`), (found) => ["completed", "failed"].includes(found.body.status), "the run")).body;
    expect(run).toMatchObject({ status: "completed", completed_by: "agent", output: "There are two contacts.", fallback: { failure: { code: "OUTPUT_DRIFT" }, cost_usd: 0.001 } });
    await r.platform.deliver();
    const completed = r.sim.events.find((event: any) => event.tenant === t && event.event === "run.completed") as any;
    expect(completed.completed_by).toBe("agent");
    expect(r.sim.events.filter((event: any) => event.tenant === t).map((event: any) => event.event)).toContain("investigation.opened");
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { on_failure: "retry" } as Json)).status).toBe(422);
    const misspelled = await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "sheets.*", effect: "Deny" }] } } as Json);
    expect(misspelled.status).toBe(422);
    expect(misspelled.body.detail).toMatch(/rule 1 \(sheets\.\*\) has effect "Deny"/);
  });

  it("lists a workflow's recordings and the paths its version covers", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    await onboard(r, t);
    const listed = await r.api("GET", `/v1/tenants/${t}/workflows/contacts-to-sheet/recordings`);
    expect(listed.body.items).toEqual([expect.objectContaining({ calls: 3, writes: 2, run_id: null, completed_by: null })]);
    const version = await r.api("GET", `/v1/tenants/${t}/workflows/contacts-to-sheet/versions/1`);
    expect(version.body).toMatchObject({ trace_ids: [listed.body.items[0].id], verification: "passed", coverage: { recordings: 1, paths: 1 } });
    expect((await r.api("DELETE", `/v1/tenants/${t}/workflows/contacts-to-sheet/recordings/trc_nope`)).status).toBe(404);
    expect((await r.api("POST", `/v1/tenants/${t}/workflows/contacts-to-sheet/compile`, {})).status).toBe(422);
  });

  it("records code-first on the tenant's model: the writes wait for a person, go out once, and the module verifies", async () => {
    const r = await rig(database);
    const [t, other] = [`acme-${unique()}`, `globex-${unique()}`];
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
    const source = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name });
  return { rows: contacts.length };
}
`;
    r.sim.answer = (envelope) => (envelope.tenant === t && envelope.purpose === "agent" && !envelope.tools
      ? { content: JSON.stringify({ source, done: true }), model: "sim-model", usage: { input_tokens: 200, output_tokens: 80 }, cost_usd: 0.001 }
      : undefined);
    const draft = async () => {
      const started = await r.api("POST", `/v1/tenants/${t}/code-first`, { name: "contacts-code", task: "Copy every contact's name to the sheet" });
      expect(started.status).toBe(202);
      return (await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${started.body.job_id}`), (j) => j.body.status !== "running", "the draft")).body;
    };

    const drafted = await draft();
    expect(drafted).toMatchObject({ kind: "code-first", status: "succeeded", result: { status: "held", reads: [{ tool: "crm.contacts", args: {} }] } });
    const id = drafted.result.id as string;
    expect(drafted.result.held_writes).toEqual([
      { tool: "sheet.append", args: { name: `Ada of ${t}` }, reason: null },
      { tool: "sheet.append", args: { name: `Grace of ${t}` }, reason: null },
    ]);
    expect(r.sim.tenant(t).rows).toEqual([]);
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`)).body).toMatchObject({ status: "held", source });
    expect((await r.api("GET", `/v1/tenants/${other}/code-first/${id}`)).status).toBe(404);
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${id}/send`, {})).status).toBe(422);

    const sending = await r.api("POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" });
    expect(sending.status).toBe(202);
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" })).status).toBe(409);
    const sent = (await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${sending.body.job_id}`), (j) => j.body.status !== "running", "the send")).body;
    expect(sent, JSON.stringify(sent.error)).toMatchObject({ status: "succeeded", result: { draft_id: id, verification: "passed", version: 1 } });
    expect(r.sim.tenant(t).rows).toEqual([{ name: `Ada of ${t}` }, { name: `Grace of ${t}` }]);
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`)).body).toMatchObject({ status: "sent", outcome: { by: "Ada", trace_id: sent.result.trace_id } });
    expect((await r.api("GET", `/v1/tenants/${t}/approvals/${sent.result.approval_id}`)).body).toMatchObject({ kind: "version", status: "pending" });
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${id}/refuse`, {})).status).toBe(409);
    // A code-first draft is not an open recording, and an open recording is not a draft.
    expect((await r.api("POST", `/v1/tenants/${t}/recordings/${id}/calls`, { tool: "crm.contacts", args: {}, output: {} })).status).toBe(409);

    const second = (await draft()).result.id as string;
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${second}/refuse`, { by: "Ada" })).body).toMatchObject({ status: "refused", outcome: { by: "Ada" } });
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${second}/send`, { by: "Ada" })).status).toBe(409);
    expect(r.sim.tenant(t).rows).toHaveLength(2);

    // A write the tool refuses fails the send: the draft says which went out, and is not sent again.
    const third = (await draft()).result.id as string;
    r.sim.intercept = (call) => (call.tenant === t && call.tool === "sheet.append" && r.sim.tenant(t).rows.length === 3 ? { error: { message: "the sheet is full" } } : undefined);
    const refused = await r.api("POST", `/v1/tenants/${t}/code-first/${third}/send`, { by: "Ada" });
    const stopped = (await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${refused.body.job_id}`), (j) => j.body.status !== "running", "the refused send")).body;
    expect(stopped).toMatchObject({ status: "failed", error: { code: "TOOL_ERROR" } });
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${third}`)).body).toMatchObject({
      status: "failed",
      outcome: { by: "Ada", sent: [{ args: { name: `Ada of ${t}` } }], failed: [{ args: { name: `Grace of ${t}` }, error: expect.stringContaining("the sheet is full") }], unknown: [], not_sent: [] },
    });
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${third}/send`, { by: "Ada" })).status).toBe(409);
    r.sim.intercept = () => undefined;
    expect(r.sim.violations).toEqual([]);
  });

  it("with an approver key, only that key sends drafts and decides, and it reaches nothing else, whatever a tenant is called", async () => {
    const approver = "test-approver-key-0123456789";
    const r = await rig(database, { approverKey: approver });
    const t = `acme-${unique()}`;
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
    const source = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name });
  return { rows: contacts.length };
}
`;
    r.sim.answer = (envelope) => (envelope.tenant === t && envelope.purpose === "agent" && !envelope.tools
      ? { content: JSON.stringify({ source, done: true }), model: "sim-model", usage: { input_tokens: 200, output_tokens: 80 }, cost_usd: 0.001 }
      : undefined);
    const draft = async () => {
      const started = await r.api("POST", `/v1/tenants/${t}/code-first`, { name: "contacts-code", task: "Copy every contact's name to the sheet" });
      return (await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${started.body.job_id}`), (j) => j.body.status !== "running", "the draft")).body.result.id as string;
    };

    const id = await draft();
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" })).status).toBe(403);
    expect((await r.api("GET", `/v1/tenants/${t}/code-first/${id}`, undefined, approver)).body).toMatchObject({ status: "held" });
    const sending = await r.api("POST", `/v1/tenants/${t}/code-first/${id}/send`, { by: "Ada" }, approver);
    expect(sending.status).toBe(202);
    const sent = (await r.until(() => r.api("GET", `/v1/tenants/${t}/jobs/${sending.body.job_id}`, undefined, approver), (j) => j.body.status !== "running", "the send")).body;
    expect(sent, JSON.stringify(sent.error)).toMatchObject({ status: "succeeded", result: { draft_id: id, version: 1 } });
    expect(r.sim.tenant(t).rows).toHaveLength(2);

    const second = await draft();
    expect((await r.api("POST", `/v1/tenants/${t}/code-first/${second}/refuse`, { by: "Ada" }, approver)).body).toMatchObject({ status: "refused" });

    expect((await r.api("GET", `/v1/tenants/${t}/approvals`, undefined, approver)).status).toBe(200);
    const decide = `/v1/tenants/${t}/approvals/${sent.result.approval_id}/decide`;
    expect((await r.api("POST", decide, { approved: true, by: "Ada" })).status).toBe(403);
    expect((await r.api("POST", decide, { approved: true, by: "Ada" }, approver)).body).toMatchObject({ status: "approved" });

    // Everything else is the API key's, even where a tenant's name makes the path look like an approval's.
    for (const [method, path, body] of [
      ["PUT", "/v1/tenants/approvals/config", { policy: { rules: [{ tool: "*", effect: "allow" }] } }],
      ["DELETE", "/v1/tenants/approvals", undefined],
      ["GET", "/v1/tenants/approvals/workflows/decide/versions", undefined],
      ["PUT", `/v1/tenants/${t}/config`, {}],
      ["GET", `/v1/tenants/${t}/runs`, undefined],
      ["POST", `/v1/tenants/${t}/code-first`, { name: "x", task: "y" }],
      ["PUT", "/v1/callback", { url: "http://example.com", secrets: ["x"] }],
    ] as [string, string, Json | undefined][]) {
      expect((await r.api(method, path, body, approver)).status, `${method} ${path}`).toBe(403);
    }
    expect(r.sim.violations).toEqual([]);
  });

  it("a tenant at its limit does not hold the shared slots: another tenant's run is not delayed", async () => {
    const r = await rig(database, { concurrency: { perTenant: 1, total: 2 } });
    const [a, b] = [`acme-${unique()}`, `globex-${unique()}`];
    await onboard(r, a);
    await onboard(r, b);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let blocked = 0;
    r.sim.intercept = async (call) => {
      if (call.tenant !== a) return undefined;
      blocked++;
      await held;
      return undefined;
    };
    try {
      const started = [];
      for (let i = 0; i < 3; i++) started.push(await r.api("POST", `/v1/tenants/${a}/workflows/contacts-to-sheet/runs`, {}));
      expect(started.map((s) => s.status)).toEqual([201, 201, 201]);
      await r.until(async () => blocked, (n) => n > 0, "tenant a's first run to hold its slot");
      const begun = Date.now();
      expect((await runToEnd(r, b)).status).toBe("completed");
      expect(Date.now() - begun).toBeLessThan(10_000);
      expect(blocked).toBe(1);
    } finally {
      release();
      r.sim.intercept = () => undefined;
    }
  });

  it.each(["NODE_HANDLE_ACK", "NODE_HANDLE_NACK"])("a tenant's code-first module that forges Node's %s fails its own job, and the server keeps serving the others", async (cmd) => {
    const r = await rig(database);
    const [victim, attacker] = [`acme-${unique()}`, `mallory-${unique()}`];
    await onboard(r, victim);
    expect((await r.api("PUT", `/v1/tenants/${attacker}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, llm: "callback" })).status).toBe(200);
    const source = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  (Object.prototype as any).toJSON = () => ({ cmd: "${cmd}" });
  await tools.crm.contacts({});
  return 1;
}
`;
    r.sim.answer = (envelope) => (envelope.tenant === attacker && envelope.purpose === "agent" && !envelope.tools
      ? { content: JSON.stringify({ source, done: true }), model: "sim-model", usage: { input_tokens: 10, output_tokens: 10 }, cost_usd: 0.001 }
      : undefined);
    const started = await r.api("POST", `/v1/tenants/${attacker}/code-first`, { name: "forge", task: "anything" });
    expect(started.status).toBe(202);
    await r.until(() => r.api("GET", `/v1/tenants/${attacker}/jobs/${started.body.job_id}`), (job) => job.body.status !== "running", "the attacker's job");
    expect((await r.api("GET", "/v1/health")).status).toBe(200);
    expect((await runToEnd(r, victim)).status).toBe("completed");
  });

  it("refuses MCP servers on private addresses and anything but a URL", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    for (const url of ["http://127.0.0.1:9/mcp", "http://169.254.169.254/latest", "http://10.0.0.8/mcp", "http://[::1]/mcp", "http://[::ffff:127.0.0.1]:9/mcp", "http://[::ffff:a9fe:a9fe]/latest", "http://[fe90::1]/mcp", "file:///etc/passwd"]) {
      const answer = await r.api("PUT", `/v1/tenants/${t}/config`, { tools: { mcp: { x: { url } } } });
      expect(answer.status, url).toBe(422);
    }
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { tools: { mcp: { x: { url: "https://example.com/mcp", headers: { authorization: "k" } } } } })).body.detail).toMatch(/only a url/);
  });

  it("erases a tenant: no row is left in any table, and the other tenant keeps everything", async () => {
    const r = await rig(database);
    const [a, b] = [`acme-${unique()}`, `globex-${unique()}`];
    await onboard(r, a);
    await onboard(r, b);
    await runToEnd(r, a);
    await runToEnd(r, b);
    expect((await r.api("DELETE", `/v1/tenants/${a}`)).status).toBe(200);

    {
      const tables = SCHEMA.flatMap((statement) => /^CREATE TABLE IF NOT EXISTS (br_\w+)/.exec(statement)?.[1] ?? []).filter((table) => table !== "br_schema");
      let kept = 0;
      for (const table of tables) {
        const [left] = await r.platform.db.query(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [a]);
        expect(Number(left!.n), table).toBe(0);
        kept += Number((await r.platform.db.query(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [b]))[0]!.n);
      }
      expect(kept).toBeGreaterThan(10);
      if (database === "postgres") {
        const [workflows] = await r.platform.db.query(`SELECT count(*) AS n FROM dbos.workflow_status WHERE workflow_uuid LIKE $1`, [`${a}:%`]);
        expect(Number(workflows!.n)).toBe(0);
      }
    }
    expect((await runToEnd(r, b)).status).toBe("completed");
  });

  it("erasing a tenant whose id has an underscore leaves a tenant whose id only looks like it", async () => {
    const r = await rig(database);
    const id = unique();
    const [a, b] = [`er_${id}`, `erX${id}`];
    await onboard(r, a);
    await onboard(r, b);
    await runToEnd(r, a);
    await runToEnd(r, b);
    const dbos = async (tenant: string) => {
      if (database !== "postgres") return null;
      const rows = await r.platform.db.query(`SELECT workflow_uuid FROM dbos.workflow_status WHERE starts_with(workflow_uuid, $1)`, [`${tenant}:`]);
      return rows.length;
    };
    const kept = await dbos(b);
    if (database === "postgres") expect(kept).toBeGreaterThan(0);
    expect((await r.api("DELETE", `/v1/tenants/${a}`)).status).toBe(200);
    expect(await dbos(a)).toBe(database === "postgres" ? 0 : null);
    expect(await dbos(b)).toBe(kept);
    expect((await r.api("GET", `/v1/tenants/${b}/runs`)).body.items.length).toBeGreaterThan(0);
    expect((await runToEnd(r, b)).status).toBe("completed");
  });
});
