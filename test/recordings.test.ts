import { afterEach, describe, expect, it } from "vitest";
import { ZERO_USAGE, type AgentResult, type Json } from "./api.js";
import { activate, DATABASES, open, runOnce, SOURCE, stubProvider, traceOf, World, type Bench } from "./helpers.js";
import { pathOf } from "../src/verify/tape.js";

/** The rule both recordings show: rows when there are items, a note to ops when there are none. */
const BRANCHED = SOURCE.replace(
  "  for (const item of items)",
  '  if (items.length === 0) {\n    await tools.mail.send({ to: "ops", text: "No items today." });\n    return { rows: 0 };\n  }\n  for (const item of items)',
);

/** A second day: the shop had nothing, and the agent told ops instead. */
const quietDay = (world: World) => traceOf(world, [["shop.list", {}, { items: [] }], ["mail.send", { to: "ops", text: "No items today." }]]);

describe.each(DATABASES)("several recordings, on %s", (database) => {
  let bench: Bench | null = null;
  afterEach(async () => {
    await bench?.project.close();
    bench = null;
  });

  it("compiles one module from two recordings, replays each, and counts the paths they cover", async () => {
    const provider = stubProvider([{ source: BRANCHED }]);
    bench = await open({ database, provider });
    const second = { ...quietDay(bench.world), name: "sync" };
    await bench.project.store.saveTrace(second);

    const result = await bench.project.compile([bench.trace.id, second.id]);
    expect(result.report.status).toBe("passed");
    expect(result.version.traceIds).toEqual([bench.trace.id, second.id]);
    expect(provider.prompts[0]).toContain("Recording 2 of 2");
    expect(result.report.coverage).toEqual({ recordings: 2, paths: 2 });
    const checks = Object.fromEntries(result.report.checks.map((check) => [check.id, check.status]));
    expect(checks).toMatchObject({ replay: "pass", writes: "pass", "replay:2": "pass", "writes:2": "pass", coverage: "pass" });
    // Both joined the workflow: the next compile starts from them.
    expect((await bench.project.recordings("sync")).map((trace) => trace.id)).toEqual([bench.trace.id, second.id]);
    expect(bench.world.sent).toEqual([]);
  });

  it("fails a module that reproduces one recording but not the other, and the new recording does not join", async () => {
    bench = await open({ database, provider: stubProvider([{ source: SOURCE }]) });
    expect((await bench.project.compile(bench.trace.id)).report.status).toBe("passed");
    const second = { ...quietDay(bench.world), name: "sync" };
    await bench.project.store.saveTrace(second);

    const result = await bench.project.compile(second.id, { maxTries: 1 });
    expect(result.report.status).toBe("failed");
    expect(result.report.checks.find((check) => check.id === "writes:2")).toMatchObject({ status: "fail", detail: expect.stringContaining("mail.send") });
    expect((await bench.project.recordings("sync")).map((trace) => trace.id)).toEqual([bench.trace.id]);
  });

  it("adds a recording to a workflow that is already active, and keeps the old one", async () => {
    // Compiled from the quiet day alone, the module has no sheet to write to.
    const quietOnly = BRANCHED.slice(0, BRANCHED.indexOf("  for (const item of items)")) + "  throw new Error(\"only quiet days were recorded\");\n}\n";
    const provider = stubProvider([{ source: BRANCHED }, { source: quietOnly }]);
    bench = await open({ database, provider });
    await activate(bench);
    const second = { ...quietDay(bench.world), name: "sync" };
    await bench.project.store.saveTrace(second);
    const result = await bench.project.compile(second.id);
    expect(result.report.status).toBe("passed");
    expect(result.version.traceIds).toEqual([bench.trace.id, second.id]);
    // `only` leaves the earlier ones out.
    const alone = await bench.project.compile(second.id, { only: true });
    expect(alone.version.traceIds).toEqual([second.id]);
  });

  it("a repair keeps the run an agent finished as a recording, with the agent's writes in it", async () => {
    const fixed = SOURCE.replace("item.cents / 100", '("amount" in item ? item.amount / 100 : item.cents / 100)');
    const provider = stubProvider([{ explanation: "The shop renamed cents to amount.", source: fixed }], async (request): Promise<AgentResult> => {
      const { items } = (await request.call("shop.list", {})) as { items: { id: string; amount: number }[] };
      for (const item of items) await request.call("sheet.append", { id: item.id, euros: item.amount / 100 });
      return { text: "done", json: null, usage: ZERO_USAGE, costUsd: 0, durationMs: 1, model: "stub-agent", turns: 1 };
    });
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench);
    bench.world.items = [{ id: "a", amount: 1200 }, { id: "b", amount: 3450 }];
    const run = await runOnce(bench);
    expect(run.fallback).not.toBeNull();
    const [investigation] = await bench.project.store.listInvestigations();

    const proposal = await bench.project.repair(investigation!.id);
    expect(proposal.report.status).toBe("passed");
    const fromRun = (await bench.project.recordings("sync")).find((trace) => trace.run?.id === run.id)!;
    expect(fromRun.run).toMatchObject({ completedBy: "agent", input: {} });
    expect(fromRun.calls.filter((call) => call.effect === "write").map((call) => call.args)).toEqual([{ id: "a", euros: 12 }, { id: "b", euros: 34.5 }]);
    expect(proposal.report.coverage).toEqual({ recordings: 2, paths: 1 });
  });
});

describe("paths", () => {
  it("counts the order of tools, with a loop counted once whatever its length", () => {
    const key = (tool: string, args: Json = {}) => `${tool}\n${JSON.stringify(args)}`;
    expect(pathOf([key("shop.list"), key("sheet.append", { id: 1 }), key("sheet.append", { id: 2 })]))
      .toBe(pathOf([key("shop.list"), key("sheet.append", { id: 1 })]));
    expect(pathOf([key("shop.list"), key("mail.send")])).toBe("shop.list > mail.send");
  });
});
