import { afterEach, describe, expect, it } from "vitest";
import { compile } from "../src/compile/compile.js";
import { diffWrites, mutate } from "../src/verify/tape.js";
import type { VerificationReport } from "../src/types.js";
import { addVersion, open, SOURCE, standardTrace, stubProvider, World, type Bench } from "./helpers.js";

describe("verification", () => {
  let bench: Bench | undefined;
  afterEach(async () => { await bench?.project.close(); bench = undefined; });
  const judge = async (source: string, options: { live?: boolean; world?: World } = {}): Promise<{ report: VerificationReport; check: (id: string) => VerificationReport["checks"][number] }> => {
    bench = await open(options.world ? { world: options.world } : {});
    await addVersion(bench, source);
    const { report } = await bench.project.verify("sync", { live: options.live ?? false });
    return { report, check: (id) => report.checks.find((item) => item.id === id)! };
  };

  it("passes a faithful script, and sends nothing while doing it", async () => {
    const { report } = await judge(SOURCE, { live: true });
    expect(report.status).toBe("passed");
    expect(report.checks.map((item) => [item.id, item.status])).toEqual(
      [["integrity", "pass"], ["replay", "pass"], ["writes", "pass"], ["determinism", "pass"], ["not-copied", "pass"], ["coverage", "pass"], ["dry-run", "pass"]]);
    expect(report.writes).toHaveLength(2);
    expect(bench!.world.sent.map((call) => call.tool)).toEqual(["shop.list"]);
  });

  it("fails a script that copied the recorded numbers", async () => {
    const { report, check } = await judge(SOURCE.replace("euros: item.cents / 100", 'euros: item.id === "a" ? 12 : 34.5'));
    expect(check("writes").status).toBe("pass");
    expect(check("not-copied")).toMatchObject({ status: "fail", detail: expect.stringContaining("hard-coded") });
    expect(report.status).toBe("failed");
  });

  it.each([
    ["a wrong figure", SOURCE.replace("/ 100", "/ 10"), /recorded 12, script wrote 120/],
    ["a missing write", SOURCE.replace("of items)", "of items.slice(1))"), /made 2 write\(s\), the script made 1/],
    ["an extra write", SOURCE.replace("return {", 'await tools.sheet.append({ id: "z", euros: 1 });\n  return {'), /made 2 write\(s\), the script made 3/],
  ])("fails %s", async (_name, source, detail) => {
    const { report, check } = await judge(source);
    expect(report.status).toBe("failed");
    expect(check("writes").detail).toMatch(detail);
  });

  it("fails a script that crashes, and one that reads what was never recorded", async () => {
    expect((await judge(SOURCE.replace("return {", 'throw new Error("boom");\n  return {'))).check("replay").detail).toContain("boom");
    await bench!.project.close();
    const world = new World();
    world.tools[0]!.inputSchema = { type: "object", properties: { page: { type: "integer" } } };
    expect((await judge(SOURCE.replace("list({})", "list({ page: 2 })"), { world })).check("replay").detail).toContain("not in the recording");
  });

  it("the dry run catches a world that moved on since the recording", async () => {
    const world = new World();
    bench = await open({ world });
    await addVersion(bench);
    world.items = [{ id: "a" }];
    const { report, approvalId } = await bench.project.verify("sync", { live: true });
    expect(report.status).toBe("failed");
    expect(report.checks.at(-1)).toMatchObject({ id: "dry-run", status: "fail", detail: expect.stringContaining("OUTPUT_DRIFT") });
    expect(approvalId).toBeNull();
    expect(world.writes).toEqual([]);
  });

  it("reworded prose passes with a warning if it states the same figures, and fails otherwise", () => {
    const write = (text: string) => [{ tool: "mail.send", args: { text } }];
    const recorded = write("We matched 4 invoices for a total of 120.50 today");
    expect(diffWrites(recorded, write("Today 4 invoices were matched, totalling 120.50 in all"))).toMatchObject({ mismatches: [], reworded: [expect.any(String)] });
    expect(diffWrites(recorded, write("Today 5 invoices were matched, totalling 120.50 in all")).mismatches).toHaveLength(1);
    expect(diffWrites(write("paid"), write("failed")).mismatches).toHaveLength(1);
  });

  it("mutation moves figures that flow into writes, and leaves read arguments alone", () => {
    const trace = standardTrace(new World());
    const mutation = mutate(trace)!;
    expect(mutation.flowing.map((item) => item.before)).toEqual([12, 34.5]);
    expect(mutation.calls[0]!.output).toEqual({ items: [{ id: "a", cents: 1207 }, { id: "b", cents: 3457 }] });
    expect(trace.calls[0]!.output).toEqual({ items: [{ id: "a", cents: 1200 }, { id: "b", cents: 3450 }] });
  });
});

describe("compiling", () => {
  it("sends failures back to the model, and never lets it touch the checks", async () => {
    const copied = SOURCE.replace("euros: item.cents / 100", 'euros: item.id === "a" ? 12 : 34.5');
    const provider = stubProvider([{ source: 'import x from "y";' }, { source: copied }, { source: SOURCE }]);
    const bench = await open({ provider });
    const result = await bench.project.compile("sync");
    expect(result).toMatchObject({ tries: 3, report: { status: "passed" }, version: { version: 2, parentVersion: 1, generatedBy: "stub/stub" } });
    expect(provider.prompts[1]).toContain("cannot import");
    expect(provider.prompts[2]).toContain("hard-coded");
    expect(result.version.envelope.permissions.map((tool) => tool.name)).toEqual(["shop.list", "sheet.append"]);
    expect(await bench.project.store.activeVersion("sync")).toBeNull();
    await bench.project.close();
  });

  it("refuses a recording in which nothing worked", async () => {
    const world = new World();
    const trace = { ...standardTrace(world), calls: [] };
    await expect(compile({ traces: [trace], provider: stubProvider([]), config: { limits: { wallMs: 1, memoryMb: 1, maxToolCalls: 1 } }, store: null as never, verify: null as never })).rejects.toMatchObject({ code: "STATE" });
  });
});
