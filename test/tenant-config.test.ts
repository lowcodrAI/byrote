import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startPlatformServer } from "../src/platform/start.js";
import type { Json } from "../src/types.js";
import { DATABASES } from "./helpers.js";
import { KEY, onboard, rig, unique } from "./platform-rig.js";

// Every value in a tenant's config is the tenant's. One of the wrong type that is only met when the tenant is
// opened fails where every tenant is opened: at start.

describe("PUT /config", () => {
  it.each<[Json, RegExp]>([
    [{ idempotent: 5 }, /idempotent must be a list/],
    [{ idempotent: ["ok", 1] }, /idempotent must be a list/],
    [{ limits: [] }, /limits must be an object/],
    [{ limits: { maxToolCalls: 0 } }, /limits\.maxToolCalls must be a whole number, 1 or more/],
    [{ limits: { memoryMb: "64" } }, /limits\.memoryMb must be a whole number/],
    [{ limits: { cpu: 1 } }, /limits: unknown key "cpu"/],
    [{ effects: { "a.b": "maybe" } }, /effects\.a\.b must be read or write/],
    [{ effects: "read" }, /effects must map/],
    [{ tools: { mcp: [] } }, /tools\.mcp must map/],
    [{ tools: { mcp: { x: "https://example.com" } } }, /MCP server "x" needs a url/],
    [{ tools: { callback: "no" } }, /tools\.callback must be true or false/],
    [{ retention_days: 0.5 }, /retention_days must be a whole number/],
    [{ llm: "mine" }, /llm must be/],
    [{ triggers: { sync: "cron" } }, /the trigger of sync needs a type/],
    [{ triggers: { sync: { type: "cron" } } }, /the trigger of sync needs a schedule/],
    [[], /the config must be an object/],
    ["x", /the config must be an object/],
  ])("refuses %j with a 422 that says why", async (settings, message) => {
    const r = await rig("sqlite");
    const tenant = `acme-${unique()}`;
    const answer = await r.api("PUT", `/v1/tenants/${tenant}/config`, settings);
    expect(answer).toMatchObject({ status: 422, body: { code: "CONFIG" } });
    expect(answer.body.detail).toMatch(message);
    expect((await r.api("GET", `/v1/tenants/${tenant}/config`)).body).toEqual({});
  });

  it("accepts what the docs show", async () => {
    const r = await rig("sqlite");
    const settings = {
      policy: { rules: [{ tool: "sheets.*", effect: "ask" }], defaults: { read: "allow" } }, limits: { wallMs: 60_000, memoryMb: 64, maxToolCalls: 20 },
      tools: { callback: true }, effects: { "crm.search": "read" }, idempotent: ["crm.*"], retention_days: 30,
      triggers: { nightly: { type: "cron", schedule: "0 3 * * *" }, hook: { type: "manual" } }, llm: "callback", on_failure: { "*": "fail", report: "agent" },
    };
    const tenant = `acme-${unique()}`;
    expect((await r.api("PUT", `/v1/tenants/${tenant}/config`, settings)).status).toBe(200);
    expect((await r.api("GET", `/v1/tenants/${tenant}/config`)).body).toEqual(settings);
    expect((await r.api("GET", `/v1/tenants/${tenant}/runs`)).status).toBe(200);
  });
});

describe.each(DATABASES)("schedules and the config on %s", (database) => {
  const nightly = { type: "cron", schedule: "0 3 * * *", timezone: "Europe/Paris" };

  // A platform that sends its config at every start lost the schedules set through the trigger route, and heard nothing.
  it("a config sent without triggers keeps the ones already set, and an empty list clears them", async () => {
    const r = await rig(database);
    const tenant = `acme-${unique()}`;
    await onboard(r, tenant);
    const config = `/v1/tenants/${tenant}/config`, trigger = `/v1/tenants/${tenant}/workflows/contacts-to-sheet/trigger`;
    expect((await r.api("PUT", trigger, nightly)).status).toBe(200);
    const answer = await r.api("PUT", config, { retention_days: 30 });
    expect(answer.body).toEqual({ retention_days: 30, triggers: { "contacts-to-sheet": nightly } });
    expect((await r.api("GET", trigger)).body).toEqual({ trigger: nightly, source: "platform" });
    expect((await r.api("PUT", config, { retention_days: 30, triggers: {} })).body).toEqual({ retention_days: 30, triggers: {} });
    expect((await r.api("GET", trigger)).body).toEqual({ trigger: { type: "manual" }, source: "version" });
  });

  it("changes made at the same moment all count", async () => {
    const r = await rig(database);
    const tenant = `acme-${unique()}`;
    const names = ["one", "two", "three"];
    for (const name of names) await onboard(r, tenant, name);
    const answers = await Promise.all([
      ...names.map((name) => r.api("PUT", `/v1/tenants/${tenant}/workflows/${name}/trigger`, nightly)),
      r.api("PUT", `/v1/tenants/${tenant}/config`, { retention_days: 30 }),
    ]);
    expect(answers.map((answer) => answer.status), JSON.stringify(answers.map((answer) => answer.body))).toEqual([200, 200, 200, 200]);
    expect((await r.api("GET", `/v1/tenants/${tenant}/config`)).body).toEqual({ retention_days: 30, triggers: Object.fromEntries(names.map((name) => [name, nightly])) });
  });
});

it("starts for every other tenant when one tenant's stored config is wrong, and lets that tenant repair it", async () => {
  const root = mkdtempSync(join(tmpdir(), "byrote-boot-"));
  const env = { BYROTE_API_KEY: KEY };
  const first = await startPlatformServer({ env, port: 0, root });
  // What a server without these checks accepted and stored.
  await (await first.platform.tenant("mallory")).store.putSettings({ idempotent: 5 });
  await first.platform.tenant("alice");
  await first.close();

  const lines: string[] = [];
  const second = await startPlatformServer({ env, port: 0, root, log: (line) => lines.push(line) });
  try {
    expect(lines.join("\n")).toMatch(/mallory error could not be opened at start: idempotent must be a list/);
    const api = async (method: string, path: string, body?: unknown) => {
      const answer = await fetch(`http://127.0.0.1:${second.port}${path}`, { method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: answer.status, body: (await answer.json()) as { code?: string } };
    };
    expect((await api("GET", "/v1/tenants/alice/runs")).status).toBe(200);
    expect(await api("GET", "/v1/tenants/mallory/runs")).toMatchObject({ status: 422, body: { code: "CONFIG" } });
    expect((await api("PUT", "/v1/tenants/mallory/config", { idempotent: ["crm.*"] })).status).toBe(200);
    expect((await api("GET", "/v1/tenants/mallory/runs")).status).toBe(200);
    // The part that is wrong may be a trigger: it is not carried over, or no config could ever repair this tenant.
    const store = (await second.platform.tenant("mallory")).store;
    await store.putSettings({ triggers: { broken: { type: "cron" }, fine: { type: "manual" } } });
    expect(await api("PUT", "/v1/tenants/mallory/config", { retention_days: 7 })).toEqual({ status: 200, body: { retention_days: 7, triggers: { fine: { type: "manual" } } } });
  } finally {
    await second.close();
  }
});
