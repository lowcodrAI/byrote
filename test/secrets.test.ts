import { afterEach, describe, expect, it } from "vitest";
import { redact, redactor } from "../src/canonical.js";
import { compilePrompt } from "../src/compile/compile.js";
import { Recorder } from "../src/record/recorder.js";
import { guarded, type Json, type Trace } from "./api.js";
import { activate, addVersion, open, runOnce, SOURCE, standardTrace, traceOf, World, type Bench } from "./helpers.js";

const text = { type: "string" };
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

/** An account with two secrets, and a vault that wants one of them. */
function vault(password: object = text): World {
  const world = new World();
  (world.tools as unknown[]).push(
    { name: "crm.account", server: "crm", tool: "account", effect: "read", idempotent: false, inputSchema: object({}) },
    { name: "crm.rotate", server: "crm", tool: "rotate", effect: "write", idempotent: false, inputSchema: object({ id: text }) },
    { name: "vault.save", server: "vault", tool: "save", effect: "write", idempotent: false, inputSchema: object({ id: text, credit: { type: "number" }, password }) },
  );
  const others = world.answer.bind(world);
  world.answer = (name) =>
    name === "crm.account" ? { id: "acme", credit: 1234.5, password: "the-right-one", api_key: "another-secret" }
      : name === "crm.rotate" ? { password: "made-just-now" } : others(name);
  (world as { transport: World["transport"] }).transport = guarded(world.tools, async (def, args) => {
    world.sent.push({ tool: def.name, args });
    return world.answer(def.name);
  });
  return world;
}

const script = (password: string, before = "") => `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;
export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const a = await tools.crm.account({});
  ${before}await tools.vault.save({ id: a.id, credit: a.credit, password: ${password} });
  return "saved";
}
`;
const session = (world: World, password = "the-right-one"): Trace => traceOf(world, [["crm.account", {}], ["vault.save", { id: "acme", credit: 1234.5, password }]]);
const cleaned = (trace: Trace): Trace => ({ ...redactor()({ ...trace, tools: [] }), tools: trace.tools });
/** As byrote 0.4.0 stored it: one mark for every secret. */
const before = (trace: Trace): Trace => ({ ...redact({ ...trace, tools: [] }), tools: trace.tools });

describe("secrets in a recording", () => {
  it("have a letter each, the same one wherever the same secret is", () => {
    const clean = redactor();
    const key = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    expect(clean({ password: "one", deep: [{ api_key: "two" }], note: `use ${key}, not ${key}`, amount: 3 }))
      .toEqual({ password: "[redacted A]", deep: [{ api_key: "[redacted B]" }], note: "use [redacted C], not [redacted C]", amount: 3 });
    expect(clean({ secret: "two", password: "three", again: { password: "[redacted A]", secret: "[redacted]" } }))
      .toEqual({ secret: "[redacted B]", password: "[redacted D]", again: { password: "[redacted A]", secret: "[redacted]" } });
  });

  it("go on to AA after Z, and leave the letters a file already has", () => {
    const clean = redactor();
    expect(Array.from({ length: 28 }, (_, i) => clean({ password: `s${i}` }).password).slice(24)).toEqual(["[redacted Y]", "[redacted Z]", "[redacted AA]", "[redacted AB]"]);
    const file = { password: "new", api_key: "[redacted A]", note: "was [redacted B]" };
    expect(redactor(file)(file)).toEqual({ password: "[redacted C]", api_key: "[redacted A]", note: "was [redacted B]" });
  });

  it("are explained to the model that compiles, and only when there are some", () => {
    const world = vault();
    expect(compilePrompt(cleaned(session(world)), "")).toContain("Never write a mark in the module");
    expect(compilePrompt(standardTrace(world), "")).not.toContain("# Secrets");
  });
});

describe("a script that sends a secret", () => {
  let bench: Bench | undefined;
  afterEach(async () => { await bench?.project.close(); bench = undefined; });
  const judge = async (source: string, trace: (world: World) => Trace, live = true) => {
    bench = await open({ world: vault(), trace });
    await addVersion(bench, source);
    const { report } = await bench.project.verify("sync", { live });
    return { report, detail: report.checks.filter((check) => check.status === "fail").map((check) => check.detail).join("\n") };
  };

  it.each([["now", cleaned], ["by 0.4.0", before]])("passes with the right one, in a recording made %s, and the run sends it", async (_when, store) => {
    bench = await open({ world: vault(), trace: (world) => store(session(world)) });
    await activate(bench, script("a.password"));
    expect(await runOnce(bench)).toMatchObject({ status: "completed" });
    expect(bench.world.writes.filter((call) => call.tool === "vault.save").map((call) => call.args)).toEqual([{ id: "acme", credit: 1234.5, password: "the-right-one" }]);
  });

  it("passes when the tool's schema wants more of a secret than a made-up one has, and other fields are still checked", async () => {
    const strict = { type: "string", pattern: "^the-", maxLength: 13 };
    bench = await open({ world: vault(strict), trace: (world) => cleaned(session(world)) });
    await activate(bench, script("a.password"));
    expect(await runOnce(bench)).toMatchObject({ status: "completed" });
    await bench.project.close();
    bench = await open({ world: vault(strict), trace: (world) => cleaned(session(world)) });
    await addVersion(bench, script("a.password").replace("credit: a.credit", 'credit: "a lot" as unknown as number'));
    const { report } = await bench.project.verify("sync", { live: false });
    expect(report.checks.find((check) => check.id === "replay")!.detail).toContain("value.credit must be number");
  });

  it("fails with another one, and the reason shows marks only", async () => {
    const { report, detail } = await judge(script("a.api_key"), (world) => cleaned(session(world)));
    expect(report.status).toBe("failed");
    expect(detail).toContain('vault.save password: recorded "[redacted A]", script wrote "[redacted B]"');
  });

  it.each([
    ["the mark of the right one", cleaned, "[redacted A]"], ["the mark of 0.4.0", cleaned, "[redacted]"], ["the mark, in a recording by 0.4.0", before, "[redacted]"],
  ])("fails with %s", async (_what, store, mark) => {
    const { report, detail } = await judge(script(JSON.stringify(mark)), (world) => store(session(world)));
    expect(report.status).toBe("failed");
    expect(detail).toContain(`password is "${mark}", the text byrote puts in place of a secret`);
    expect(JSON.stringify(report)).not.toContain("byrote-secret");
  });

  it("fails with a mark inside a longer text", async () => {
    const { detail } = await judge(script('"pw:[redacted A]"'), (world) => cleaned(session(world, "the-right-one")));
    expect(detail).toContain('recorded "[redacted A]", script wrote "pw:[redacted A]"');
  });

  it("passes with one that a write returned, and shows the approver its mark", async () => {
    const trace = (world: World) => cleaned(traceOf(world, [["crm.account", {}], ["crm.rotate", { id: "acme" }], ["vault.save", { id: "acme", credit: 1234.5, password: "made-just-now" }]]));
    const { report, detail } = await judge(script("made.password", "const made = await tools.crm.rotate({ id: a.id });\n  "), trace);
    expect(detail).toBe("");
    expect(report.writes.at(-1)).toMatchObject({ tool: "vault.save", args: { password: expect.stringMatching(/^\[redacted [A-Z]\]$/) }, decision: "allow" });
  });

  it("keeps the letters of two recordings apart", async () => {
    bench = await open({ world: vault(), trace: (world) => cleaned(session(world)) });
    const { project, world } = bench;
    // The other day the agent saved the other secret, and it is the first one of that recording: A there, B here.
    const other = cleaned(traceOf(world, [["crm.account", {}, { id: "acme", credit: 1234.5, api_key: "another-secret", password: "the-right-one" }], ["vault.save", { id: "acme", credit: 1234.5, password: "another-secret" }]]));
    await project.store.saveTrace(other);
    await addVersion(bench, script("a.password"));
    const { verify } = await import("../src/verify/verify.js");
    const report = await verify({ version: await project.store.getVersion("sync", 1), traces: [bench.trace, other], config: project.config, llm: () => { throw new Error("no model"); } });
    expect(report.checks.find((check) => check.id === "writes")!.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "writes:2")).toMatchObject({ status: "fail", detail: expect.stringContaining('recorded "[redacted A]", script wrote "[redacted B]"') });
  });
});

describe("a call that holds a mark", () => {
  it("is not sent by a version approved before, whatever the policy allows", async () => {
    const bench = await open({ world: vault(), trace: (world) => before(session(world)) });
    const version = await addVersion(bench, script('"[redacted]"'));
    // As 0.4.0 would have: verified, approved, active.
    await bench.project.store.db.exec("UPDATE br_workflows SET active_version = $2 WHERE tenant_id = $1", [bench.project.config.tenant, version.version]);
    const run = await runOnce(bench);
    expect(run).toMatchObject({ status: "failed", error: { code: "POLICY_DENIED", message: expect.stringContaining('password is "[redacted]"') } });
    expect(bench.world.sent.map((call) => call.tool)).toEqual(["crm.account"]);
    await bench.project.close();
  });

  it("is not sent while recording either, and text that only mentions a mark is", async () => {
    const world = vault();
    const recorder = new Recorder(world.transport, { policy: { rules: [{ tool: "*", effect: "allow" }] } }, async () => true);
    const save = (args: Json) => recorder.call("vault.save", args);
    await expect(save({ id: "a", credit: 1, password: "[redacted]" })).rejects.toThrow(/not the secret itself/);
    expect(world.sent).toEqual([]);
    await recorder.call("mail.send", { to: "a@example.com", text: "[redacted] stays in the ticket" });
    await save({ id: "a", credit: 1, password: "hunter2" });
    expect(world.sent).toHaveLength(2);
    const trace = recorder.trace({ name: "x", task: "save it", source: "test", model: "test", startedAt: 0, finalText: "Saved." });
    expect(trace.calls.map((call) => (call.args as { password?: string }).password)).toEqual(["[redacted]", undefined, "[redacted A]"]);
    expect(JSON.stringify(trace)).not.toContain("hunter2");
  });
});

it("a script with no secret is judged as before", async () => {
  const bench = await open();
  await activate(bench, SOURCE);
  expect(await runOnce(bench)).toMatchObject({ status: "completed" });
  await bench.project.close();
});
