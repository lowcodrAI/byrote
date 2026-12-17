import { expect, it } from "vitest";
import { onboard, rig, unique } from "./platform-rig.js";

// A timer set to NaN fires every millisecond: a poll trigger without an interval called its tool a thousand times a second.
it("refuses a poll trigger without a whole number of seconds, through the config and through the trigger route", async () => {
  const r = await rig("sqlite");
  const tenant = `acme-${unique()}`;
  await onboard(r, tenant);
  const poll = { type: "poll", tool: "crm.contacts", idPath: "id" };
  for (const trigger of [poll, { ...poll, everySeconds: 0.001 }, { ...poll, everySeconds: "60" }, { type: "poll", everySeconds: 60 }]) {
    const byConfig = await r.api("PUT", `/v1/tenants/${tenant}/config`, { triggers: { "contacts-to-sheet": trigger } });
    expect(byConfig, JSON.stringify(trigger)).toMatchObject({ status: 422, body: { code: "CONFIG" } });
    const byRoute = await r.api("PUT", `/v1/tenants/${tenant}/workflows/contacts-to-sheet/trigger`, trigger);
    expect(byRoute.status, JSON.stringify(trigger)).toBe(422);
  }
  expect((await r.api("GET", `/v1/tenants/${tenant}/config`)).body.triggers).toBeUndefined();
  // A workflow that does not exist yet: the trigger is stored, and nothing is armed.
  expect((await r.api("PUT", `/v1/tenants/${tenant}/config`, { triggers: { later: { ...poll, everySeconds: 3600 } } })).status).toBe(200);
});
