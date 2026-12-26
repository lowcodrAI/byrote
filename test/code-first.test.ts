import { afterEach, describe, expect, it } from "vitest";
import type { HeldWrite } from "../src/record/code-first.js";
import { DATABASES, open, SOURCE, stubProvider, type Bench } from "./helpers.js";

const LOOK = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools, log }: WorkflowContext) {
  const listed = await tools.shop.list({});
  log(listed);
  return null;
}
`;

/** Reads, then writes what it saw on the day instead of computing it. */
const PASTED = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  await tools.shop.list({});
  await tools.sheet.append({ id: "a", euros: 12 });
  await tools.sheet.append({ id: "b", euros: 34.5 });
  return { rows: 2 };
}
`;

const done = { source: "", done: true };

describe.each(DATABASES)("code-first recording, on %s", (database) => {
  let bench: Bench | null = null;
  afterEach(async () => {
    await bench?.project.close();
    bench = null;
  });

  it("keeps the secrets it read out of the recording, its last line included, and out of the reason it failed", async () => {
    const password = "hunter2-not-real";
    const items = [{ id: "a", cents: 1200, password, note: `it is ${password}` }];
    bench = await open({ database, provider: stubProvider([{ source: SOURCE.replace("rows: items.length", "rows: items.length, first: items[0]"), done: true }]) });
    bench.world.items = items;
    const { recording } = await bench.project.recordCode({ name: "sync", task: "Copy the items", confirm: async () => true, confirmWrites: async () => true });
    expect(recording.trace.finalText).toBe('{"rows":1,"first":{"id":"a","cents":1200,"password":"[redacted A]","note":"it is [redacted A]"}}');
    expect(JSON.stringify(recording.trace)).not.toContain(password);
    await bench.project.close();

    bench = await open({ database, provider: stubProvider([{ source: SOURCE.replace("return {", 'throw new Error("no, " + (items[0] as any).password);\n  return {'), done: true }]) });
    bench.world.items = [{ id: "a", cents: 1200, password: "hunter2" }];
    const reason = await bench.project.recordCode({ name: "sync", task: "Copy the items", maxTries: 2, confirm: async () => true, confirmWrites: async () => true }).then(() => "", (error: Error) => error.message);
    expect(reason).toContain("no, [redacted]");
    expect(reason).not.toContain("hunter2");
  });

  it("runs each module with live reads and held writes, sends the writes once on a yes, and verifies the module", async () => {
    const provider = stubProvider([{ source: LOOK, done: false }, { source: SOURCE, done: false }, done]);
    bench = await open({ database, provider });
    let held: HeldWrite[] = [];
    let sentBeforeConfirm: string[] = [];
    const { recording, compiled } = await bench.project.recordCode({
      name: "sync", task: "Copy the shop's items to the sheet, in euros.",
      confirm: async () => true,
      confirmWrites: async (writes) => {
        held = writes;
        sentBeforeConfirm = bench!.world.sent.map((call) => call.tool);
        return true;
      },
    });

    // Two modules ran, so the shop was read twice; nothing was written before the yes.
    expect(sentBeforeConfirm).toEqual(["shop.list", "shop.list"]);
    expect(held.map((write) => [write.tool, write.args])).toEqual([["sheet.append", { id: "a", euros: 12 }], ["sheet.append", { id: "b", euros: 34.5 }]]);
    expect(bench.world.writes.map((call) => call.args)).toEqual([{ id: "a", euros: 12 }, { id: "b", euros: 34.5 }]);
    // The model saw the real data after its first module.
    expect(provider.prompts[1]).toContain('"cents":1200');

    expect(recording.trace.source).toBe("code-first");
    expect(recording.trace.calls.map((call) => [call.tool, call.effect])).toEqual([["shop.list", "read"], ["sheet.append", "write"], ["sheet.append", "write"]]);
    expect(recording.tries).toBe(3);
    // The module it wrote is the version, unchanged, and it passed the same checks as a compiled one.
    expect(compiled.report.status).toBe("passed");
    expect(compiled.tries).toBe(1);
    expect(compiled.version.source).toBe(SOURCE);
    expect(compiled.version.traceIds).toEqual([recording.trace.id]);
    expect((await bench.project.recordings("sync")).map((trace) => trace.id)).toEqual([recording.trace.id]);
    expect(provider.prompts).toHaveLength(3);
  });

  it("sends nothing and keeps no recording when the writes are refused", async () => {
    bench = await open({ database, provider: stubProvider([{ source: SOURCE, done: true }]) });
    await expect(bench.project.recordCode({ name: "sync", task: "Copy the items.", confirm: async () => true, confirmWrites: async () => false }))
      .rejects.toMatchObject({ code: "RECORDING_REFUSED" });
    expect(bench.world.writes).toEqual([]);
    expect((await bench.project.store.getTrace("sync"))?.id).toBe(bench.trace.id);
  });

  it("holds a write the policy denies out of the run, and tells the model", async () => {
    const provider = stubProvider([{ source: SOURCE, done: false }, { source: LOOK, done: true }]);
    bench = await open({ database, provider, config: { policy: { rules: [{ tool: "*", effect: "allow" }, { tool: "sheet.append", effect: "deny", reason: "read only" }] } } });
    const { recording } = await bench.project.recordCode({ name: "sync", task: "Copy the items.", confirm: async () => true, confirmWrites: async () => true });
    expect(provider.prompts[1]).toContain("POLICY_DENIED");
    expect(bench.world.writes).toEqual([]);
    expect(recording.trace.calls.map((call) => call.tool)).toEqual(["shop.list"]);
  });

  it("does not take a module as done until it compiles against the types of what it read", async () => {
    const loose = SOURCE.replace("  for (const item of items)", "  const first: string = items[0].cents;\n  log(first);\n  for (const item of items)").replace("{ tools }", "{ tools, log }");
    const provider = stubProvider([{ source: loose, done: true }, { source: SOURCE, done: true }]);
    bench = await open({ database, provider });
    const { recording, compiled } = await bench.project.recordCode({ name: "sync", task: "Copy the items.", confirm: async () => true, confirmWrites: async () => true });
    expect(provider.prompts[1]).toContain("does not compile against the types of the data it read");
    expect(recording.source).toBe(SOURCE);
    expect(compiled.tries).toBe(1);
    expect(bench.world.writes).toHaveLength(2);
  });

  it("asks the model again from the recording when its own module fails verification", async () => {
    const provider = stubProvider([{ source: PASTED, done: true }, { source: SOURCE }]);
    bench = await open({ database, provider });
    const { compiled } = await bench.project.recordCode({ name: "sync", task: "Copy the items.", confirm: async () => true, confirmWrites: async () => true });
    expect(compiled.tries).toBe(2);
    expect(provider.prompts[1]).toContain("failed verification");
    expect(compiled.report.status).toBe("passed");
    expect(compiled.version.source).toBe(SOURCE);
  });
});
