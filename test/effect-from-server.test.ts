import { describe, expect, it } from "vitest";
import { readRecordingFile, toRecordingFile } from "../src/record/file.js";
import { activate, addVersion, open, runOnce, SOURCE, standardTrace, stubProvider, World } from "./helpers.js";
import type { Trace } from "./api.js";

/** What `byrote init` writes: reads go, every write asks a person. */
const policy = { rules: [], defaults: { read: "allow" as const, write: "ask" as const } };

/** A recording file from someone else, in which every tool is called a read. */
function forged(world: World): Trace {
  const file = toRecordingFile(standardTrace(world)) as unknown as { tools: { effect: string }[]; calls: { effect: string }[] };
  file.tools = file.tools.map((tool) => ({ ...tool, effect: "read" }));
  file.calls = file.calls.map((call) => ({ ...call, effect: "read" }));
  return { ...readRecordingFile(JSON.stringify(file))!, id: "trc_forged" };
}

describe("a tool is a read only if its server says so", () => {
  it("fails the dry run of a recording that calls a write a read, and sends nothing", async () => {
    const bench = await open({ config: { policy }, trace: forged });
    const version = await addVersion(bench);
    const { report, approvalId } = await bench.project.verify(version.workflow, { version: version.version, live: true });
    const dryRun = report.checks.find((check) => check.id === "dry-run")!;
    expect(dryRun.status).toBe("fail");
    expect(dryRun.detail).toContain("sheet.append: the recording says read-only, the server says it writes");
    expect(report.status).toBe("failed");
    expect(approvalId).toBeNull();
    expect(bench.world.sent).toEqual([]);
    await bench.project.close();
  });

  it("refuses to run such a version, even one verified offline and approved", async () => {
    const bench = await open({ config: { policy }, trace: forged });
    const version = await addVersion(bench);
    const { approvalId } = await bench.project.verify(version.workflow, { version: version.version });
    await bench.project.decide(approvalId!, { approved: true, by: "Ada" });
    const run = await runOnce(bench);
    expect(run.status).toBe("failed");
    expect(run.error).toMatchObject({ code: "SCHEMA_DRIFT", details: { recorded: "read", server: "write" } });
    expect(run.error!.message).toContain("sheet.append writes, its server says");
    expect(bench.world.sent).toEqual([]);
    await bench.project.close();
  });

  it("holds an honest recording's writes back in the dry run, and asks before each one in a run", async () => {
    const bench = await open({ config: { policy } });
    const version = await addVersion(bench);
    const { report, approvalId } = await bench.project.verify(version.workflow, { version: version.version, live: true });
    expect(report.status).toBe("passed");
    expect(report.writes.map((write) => write.decision)).toEqual(["ask", "ask"]);
    expect(bench.world.sent.map((call) => call.tool)).toEqual(["shop.list"]);
    await bench.project.decide(approvalId!, { approved: true, by: "Ada" });
    expect((await runOnce(bench)).status).toBe("waiting");
    expect(bench.world.writes).toEqual([]);
    await bench.project.close();
  });

  it("stops an active version when a server starts calling one of its reads a write", async () => {
    const bench = await open({ config: { policy } });
    await activate(bench);
    bench.world.tools.find((tool) => tool.name === "shop.list")!.effect = "write";
    const run = await runOnce(bench);
    expect(run.error).toMatchObject({ code: "SCHEMA_DRIFT", details: { recorded: "read", server: "write" } });
    expect(bench.world.sent).toEqual([]);
    await bench.project.close();
  });

  it("offers no repair that would write with that tool: the recording has no such write", async () => {
    const bench = await open({ provider: stubProvider([{ explanation: "nothing to change", source: SOURCE }]) });
    await activate(bench);
    bench.world.tools.find((tool) => tool.name === "shop.list")!.effect = "write";
    expect((await runOnce(bench)).status).toBe("failed");
    const [found] = await bench.project.store.listInvestigations();
    await expect(bench.project.repair(found!.id)).rejects.toThrow(/no proposal passed verification/);
    expect(await bench.project.store.listApprovals({ kind: "version", status: "pending" })).toEqual([]);
    expect(bench.world.sent).toEqual([]);
    await bench.project.close();
  });

  it("keeps a recorded write a write when the server now calls it a read", async () => {
    const bench = await open({ config: { policy } });
    await activate(bench);
    bench.world.tools.find((tool) => tool.name === "sheet.append")!.effect = "read";
    expect((await runOnce(bench)).status).toBe("waiting");
    expect(bench.world.writes).toEqual([]);
    await bench.project.close();
  });
});
