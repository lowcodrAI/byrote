import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Byrote } from "./api.js";
import { DATABASES, PG, stubProvider, tenant, World } from "./helpers.js";

describe.each(DATABASES)("a runtime that could not start, on %s", (database) => {
  it("is started again on the next call, and kept once it has started", async () => {
    const world = new World();
    let down = true;
    let asked = 0;
    const project = await Byrote.open({
      root: mkdtempSync(join(tmpdir(), "byrote-test-")), provider: stubProvider([]),
      config: { tenant: tenant(), policy: { rules: [{ tool: "*", effect: "allow" }] }, ...(database === "postgres" ? { database: PG! } : {}) },
      tools: async () => {
        asked++;
        if (down) throw new Error("the tool server is down");
        return world.transport;
      },
    });
    try {
      // Two callers at once wait for one start, and both hear that it failed.
      const both = await Promise.allSettled([project.runtime(), project.runtime()]);
      expect(both.map((one) => one.status)).toEqual(["rejected", "rejected"]);
      expect(asked).toBe(1);
      await expect(project.runtime()).rejects.toThrow("the tool server is down");
      expect(asked).toBe(2);

      down = false;
      const runtime = await project.runtime();
      expect(await project.runtime()).toBe(runtime);
      expect(asked).toBe(3);
    } finally {
      await project.close();
    }
  });
});
