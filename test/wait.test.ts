import { afterEach, describe, expect, it } from "vitest";
import { addVersion, DATABASES, open, runOnce, type Bench } from "./helpers.js";

describe.each(DATABASES)("waiting for a run, on %s", (database) => {
  let bench: Bench | undefined;
  afterEach(async () => {
    await bench?.project.close();
    bench = undefined;
  });

  // A decision dispatches the run again, and the engine may take a while to pick it up. Until it does, the run
  // still reads "waiting", though nobody is asked anything: that is not where it stopped.
  it("after a decision, returns where the run next stops, not the decided wait it has not left yet", async () => {
    let delayMs = 0;
    bench = await open({
      database,
      config: { policy: { rules: [{ tool: "*", effect: "allow" }, { tool: "sheet.append", effect: "ask" }] } },
      gate: async (fn) => {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return fn();
      },
    });
    const version = await addVersion(bench);
    const { approvalId } = await bench.project.verify(version.workflow, { version: version.version });
    await bench.project.decide(approvalId!, { approved: true, by: "Ada" });

    const asked = await runOnce(bench);
    expect(asked.status).toBe("waiting");
    expect(bench.world.writes).toHaveLength(0);
    const runtime = await bench.project.runtime();
    const [first] = (await bench.project.store.listApprovals({ status: "pending" })).filter((item) => item.runId === asked.id);

    delayMs = 400;
    await runtime.decide(first!.id, { approved: true, by: "Ada" });
    const next = await runtime.wait(asked.id);
    expect(bench.world.writes).toHaveLength(1);
    expect(next.status).toBe("waiting");
    const pending = (await bench.project.store.listApprovals({ status: "pending" })).filter((item) => item.runId === asked.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).not.toBe(first!.id);
  });
});
