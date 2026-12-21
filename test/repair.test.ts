import { afterEach, describe, expect, it } from "vitest";
import { activate, DATABASES, open, runOnce, SOURCE, stubProvider, until, type Bench } from "./helpers.js";

const FIXED = SOURCE.replace("item.cents / 100", '("price" in item ? item.price : item.cents / 100)');

describe.each(DATABASES)("repair on %s", (database) => {
  let bench: Bench | undefined;
  afterEach(async () => { await bench?.project.close(); bench = undefined; });

  it("groups failures, proposes a verified version, and waits for a person", async () => {
    const provider = stubProvider([{ explanation: "The shop now sends price in euros.", source: FIXED }]);
    bench = await open({ database, provider });
    await activate(bench);
    bench.world.items = [{ id: "n", price: 12 }];
    const failed = [await runOnce(bench), await runOnce(bench), await runOnce(bench)];
    expect(failed.map((run) => run.status)).toEqual(["failed", "failed", "failed"]);

    const { store } = bench.project;
    const found = await store.listInvestigations();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ workflow: "sync", step: "shop.list", errorCode: "OUTPUT_DRIFT", count: 3, status: "open" });

    const proposal = await bench.project.repair(found[0]!.id);
    expect(provider.prompts).toHaveLength(1);
    // The failed run is the second recording: the proposal gets through it, and so must every later version.
    expect(proposal.report.checks.find((check) => check.id === "replay:2")).toMatchObject({ status: "pass", title: expect.stringContaining(failed[2]!.id) });
    expect(proposal.version.traceIds).toHaveLength(2);
    expect((await bench.project.recordings("sync")).map((trace) => trace.run?.id ?? null)).toEqual([null, failed[2]!.id]);
    expect(await store.activeVersion("sync")).toBe(1);
    expect((await store.getInvestigation(found[0]!.id))!.status).toBe("proposed");
    expect(bench.world.writes).toEqual([]);

    await bench.project.decide(proposal.approvalId, { approved: true, by: "Ada" });
    expect(await store.activeVersion("sync")).toBe(2);
    expect((await store.getInvestigation(found[0]!.id))!.status).toBe("resolved");
    expect((await store.getVersion("sync", 1)).source).toBe(SOURCE);
    expect((await runOnce(bench)).status).toBe("completed");
    expect(bench.world.writes.map((call) => call.args)).toEqual([{ id: "n", euros: 12 }]);
  });

  it("a run in progress finishes on the version it started with", async () => {
    bench = await open({ database, config: { policy: { rules: [{ tool: "*", effect: "allow" }, { tool: "sheet.append", effect: "ask", args: { id: "a" } }] } } });
    await activate(bench, SOURCE.replace("return { rows", "return { from: 1, rows"));
    const run = await runOnce(bench);
    expect(run).toMatchObject({ status: "waiting", version: 1 });
    await activate(bench, SOURCE.replace("return { rows", "return { from: 2, rows"));
    const [approval] = await bench.project.store.listApprovals({ kind: "tool", status: "pending" });
    await (await bench.project.runtime()).decide(approval!.id, { approved: true, by: "Ada" });
    const done = await until(async () => { const now = await bench!.project.store.getRun(run.id); return now!.status === "completed" && now; }, "completion");
    expect(done).toMatchObject({ version: 1, output: { from: 1, rows: 2 } });
  });

  it("a repair cannot use a tool the approved version did not have", async () => {
    const greedy = FIXED.replace("return {", 'await tools.mail.send({ to: "someone@example.com", text: "the sheet" });\n  return {');
    bench = await open({ database, provider: stubProvider([{ explanation: "also tell someone", source: greedy }]) });
    await activate(bench);
    bench.world.items = [{ id: "n", price: 12 }];
    await runOnce(bench);
    const [found] = await bench.project.store.listInvestigations();
    await expect(bench.project.repair(found!.id)).rejects.toThrow(/no proposal passed verification/);
    expect(await bench.project.store.listApprovals({ kind: "version", status: "pending" })).toEqual([]);
    expect(bench.world.writes).toEqual([]);
  });

  it("a proposal that does not survive the failed run is never offered", async () => {
    const stubborn = SOURCE.replace("item.cents / 100", '("price" in item ? (() => { throw new Error("still broken"); })() : item.cents / 100)');
    bench = await open({ database, provider: stubProvider([{ explanation: "trust me", source: stubborn }]) });
    await activate(bench);
    bench.world.items = [{ id: "n", price: 12 }];
    await runOnce(bench);
    const [found] = await bench.project.store.listInvestigations();
    await expect(bench.project.repair(found!.id)).rejects.toThrow(/no proposal passed verification/);
    expect((await bench.project.store.getInvestigation(found!.id))!.status).toBe("open");
    expect((await bench.project.store.listApprovals({ kind: "version", status: "pending" }))).toEqual([]);
  });
});
