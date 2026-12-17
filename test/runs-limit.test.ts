import { describe, expect, it } from "vitest";
import { DATABASES } from "./helpers.js";
import { rig, unique } from "./platform-rig.js";

describe.each(DATABASES)("GET /runs?limit= on %s", (database) => {
  it("keeps the limit between 1 and 500, and answers 400 to anything that is not a whole number", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] } })).status).toBe(200);
    const { store } = await r.platform.tenant(t);
    for (const n of [1, 2, 3]) await store.createRun({ workflow: "copy", version: 1, trigger: "api", input: { n } });
    const list = (limit?: string) => r.api("GET", `/v1/tenants/${t}/runs${limit === undefined ? "" : `?limit=${encodeURIComponent(limit)}`}`);

    expect((await list()).body.items).toHaveLength(3);
    expect((await list("2")).body.items).toHaveLength(2);
    expect((await list("100000")).body.items).toHaveLength(3);
    // SQLite reads LIMIT -1 as no limit at all, and Postgres refuses it: neither reaches the database.
    for (const low of ["-1", "0", "-500"]) {
      const listed = await list(low);
      expect(listed.status, low).toBe(200);
      expect(listed.body.items, low).toHaveLength(1);
    }
    for (const bad of ["abc", "1.5", "1e2", "0x10", "NaN", "Infinity", " 5", ""]) {
      const refused = await list(bad);
      expect(refused.status, JSON.stringify(bad)).toBe(400);
      expect(refused.body, JSON.stringify(bad)).toMatchObject({ status: 400, code: "INPUT_INVALID", detail: expect.stringContaining("limit must be a whole number") });
    }
  });

  it("answers 400 to a path that is not valid percent-encoding", async () => {
    const r = await rig(database);
    const t = `acme-${unique()}`;
    expect((await r.api("PUT", `/v1/tenants/${t}/config`, {})).status).toBe(200);
    const refused = await r.api("GET", `/v1/tenants/${t}/runs/%ff`);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ status: 400, code: "INPUT_INVALID", detail: "the path is not valid percent-encoding" });
  });
});
