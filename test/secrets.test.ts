import { afterEach, describe, expect, it } from "vitest";
import { redact, redactor } from "../src/canonical.js";
import { compilePrompt } from "../src/compile/compile.js";
import { evaluate } from "../src/policy.js";
import { Recorder } from "../src/record/recorder.js";
import { StandIns } from "../src/verify/tape.js";
import { guarded, type Json, type Trace } from "./api.js";
import { activate, addVersion, open, runOnce, SOURCE, standardTrace, traceOf, World, type Bench } from "./helpers.js";

const text = { type: "string" };
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

/** An account with two secrets, and a vault that wants one of them. */
function vault(password: object = text, account: Record<string, Json> = {}): World {
  const world = new World();
  (world.tools as unknown[]).push(
    { name: "crm.account", server: "crm", tool: "account", effect: "read", idempotent: false, inputSchema: object({}) },
    { name: "crm.rotate", server: "crm", tool: "rotate", effect: "write", idempotent: false, inputSchema: object({ id: text }) },
    { name: "vault.save", server: "vault", tool: "save", effect: "write", idempotent: false, inputSchema: object({ id: text, credit: { type: "number" }, password }) },
  );
  const others = world.answer.bind(world);
  world.answer = (name) =>
    name === "crm.account" ? { id: "acme", credit: 1234.5, password: "the-right-one", api_key: "another-secret", ...account }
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
const cleaned = (trace: Trace): Trace => ({ ...redactor().raw({ ...trace, tools: [] }), tools: trace.tools });
/** As byrote 0.4.0 stored it: one mark for every secret. */
const before = (trace: Trace): Trace => ({ ...redact({ ...trace, tools: [] }), tools: trace.tools });

describe("secrets in a recording", () => {
  it("have a letter each, the same one wherever the same secret is", () => {
    const clean = redactor();
    const key = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    expect(clean.raw({ password: "one", deep: [{ api_key: "two" }], note: `use ${key}, not ${key}`, amount: 3, secret: "" }))
      .toEqual({ password: "[redacted A]", deep: [{ api_key: "[redacted B]" }], note: "use [redacted C], not [redacted C]", amount: 3, secret: "" });
    expect(clean.stored({ secret: "two", password: "three", again: { password: "[redacted A]", secret: "[redacted]", authorization: "Bearer [redacted C]" } }))
      .toEqual({ secret: "[redacted B]", password: "[redacted D]", again: { password: "[redacted A]", secret: "[redacted]", authorization: "Bearer [redacted C]" } });
    // The word before a credential in a header is none of it: a script adds that word to a token it read.
    expect(clean.raw({ authorization: `Bearer ${key}`, note: `Bearer ${key}` })).toEqual({ authorization: "Bearer [redacted C]", note: "Bearer [redacted C]" });
  });

  it("are taken out of the texts that quote them, unless they could be any word", () => {
    const clean = redactor();
    const first = clean.raw({ note: "it is hunter2-not-real.", password: "hunter2-not-real", secret: "admin", role: "admin" });
    expect(first).toEqual({ note: "it is [redacted A].", password: "[redacted A]", secret: "[redacted B]", role: "admin" });
    expect(clean.raw("401 for (hunter2-not-real)")).toBe("401 for ([redacted A])");
  });

  it("do not share a letter with a mark that a tool returned", () => {
    const clean = redactor();
    expect(clean.raw({ note: "[redacted A]", old: "[redacted]", password: "real" })).toEqual({ note: "[redacted A]", old: "[redacted B]", password: "[redacted C]" });
    expect(clean.raw({ later: "[redacted C]" })).toEqual({ later: "[redacted D]" });
  });

  it("go on to AA after Z, and leave the letters a file already has", () => {
    const clean = redactor();
    expect(Array.from({ length: 28 }, (_, i) => clean.raw({ password: `s${i}` }).password).slice(24)).toEqual(["[redacted Y]", "[redacted Z]", "[redacted AA]", "[redacted AB]"]);
    const file = { password: "new", api_key: "[redacted A]", note: "was [redacted B]" };
    expect(redactor().stored(file)).toEqual({ password: "[redacted C]", api_key: "[redacted A]", note: "was [redacted B]" });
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
    expect(detail).toContain(`password is "${mark}", with the text byrote puts in place of a secret`);
  });

  describe("in a sentence", () => {
    const mail = (body: string) => script("a.password").replace(/await tools\.vault\.save\(.*\);/, `await tools.mail.send({ to: "ops@example.com", text: ${body} });`);
    const sent = (world: World): Trace => cleaned(traceOf(world, [["crm.account", {}], ["mail.send", { to: "ops@example.com", text: "Your new key for this account is another-secret and it is for you only" }]]));

    it.each([["as recorded", "Your new key for this account is ${a.api_key} and it is for you only"], ["in other words", "Here is the key of the account you asked us for: ${a.api_key}. Keep it safe"]])("passes with the right one, %s", async (_how, body) => {
      expect((await judge(mail(`\`${body}\``), sent)).detail).toBe("");
    });

    it.each([
      ["the mark", "Your new key for this account is [redacted B] and it is for you only", "has [redacted B] written in it, the mark and not the secret"],
      ["another secret", "Your new key for this account is ${a.password} and it is for you only", "the recorded text has [redacted B], the script's text has [redacted A]"],
      ["both", "Your new keys for this account are ${a.api_key} ${a.password} and are for you only", "the recorded text has no such secret, the script's text has [redacted A]"],
      ["a key of its own", "Your new key for this account is some-other-key and it is for you only", "the recorded text has [redacted B], the script's text does not"],
    ])("fails with %s", async (_what, body, reason) => {
      const { report, detail } = await judge(mail(`\`${body}\``), sent);
      expect(report.status).toBe("failed");
      expect(detail).toContain(reason);
    });
  });

  it("fails when it takes a text that a tool wrote like a mark", async () => {
    bench = await open({ world: vault(text, { note: "[redacted A]" }), trace: (world) => cleaned(traceOf(world, [["crm.account", {}], ["vault.save", { id: "acme", credit: 1234.5, password: "the-right-one" }]])) });
    await addVersion(bench, script("a.note"));
    expect((await bench.project.verify("sync")).report.status).toBe("failed");
  });

  it("cannot know a made-up secret: they are new each time, and no report holds one", async () => {
    const trace = cleaned(session(vault()));
    const texts = [0, 1].map(() => (new StandIns().fill(trace, 0).calls[0]!.output as { password: string }).password);
    expect(texts[0]).toMatch(/^[a-z]{20}$/);
    expect(texts[0]).not.toBe(texts[1]);
    const { report } = await judge(script("a.api_key"), () => trace);
    expect(JSON.stringify(report)).not.toMatch(/[a-z]{20}/);
  });

  it("passes when it adds Bearer to a token that it read", async () => {
    const trace = (world: World) => cleaned(traceOf(world, [["crm.account", {}], ["vault.save", { id: "acme", credit: 1234.5, password: "Bearer another-secret" }]]));
    expect((await judge(script('"Bearer " + a.api_key'), trace)).detail).toBe("");
  });

  it("does not get a made-up secret past the schema of a live read", async () => {
    const lookup = { name: "crm.lookup", server: "crm", tool: "lookup", effect: "read", idempotent: false, inputSchema: object({ table: { type: "string", enum: ["accounts"] } }) };
    const world = vault();
    (world.tools as unknown[]).push(lookup);
    (world as { transport: World["transport"] }).transport = guarded(world.tools, async (def, args) => { world.sent.push({ tool: def.name, args }); return world.answer(def.name); });
    bench = await open({ world, trace: () => cleaned(traceOf(world, [["crm.account", {}], ["crm.rotate", { id: "acme" }], ["crm.lookup", { table: "accounts" }]])) });
    await addVersion(bench, script("a.password").replace(/await tools\.vault\.save\(.*\);/, 'const made = await tools.crm.rotate({ id: a.id });\n  await tools.crm.lookup({ table: made.password as "accounts" });'));
    const { report } = await bench.project.verify("sync", { live: true });
    expect(report.checks.find((check) => check.id === "dry-run")!.detail).toContain("TOOL_INPUT_INVALID");
    expect(world.sent.map((call) => call.tool)).toEqual(["crm.account"]);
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
    for (const args of [{ password: "[redacted A] " }, { authorization: "Bearer [redacted A]" }, { headers: { "x-api-key": "[redacted A]" } }, { tokens: ["[redacted A]"] }, { credentials: { value: "[redacted]" } }] as Json[]) {
      expect(evaluate({ tool: "any.call", args, effect: "write" }, { policy: { rules: [{ tool: "*", effect: "allow" }] }, granted: null }), JSON.stringify(args)).toMatchObject({ effect: "deny" });
    }
    expect(world.sent).toEqual([]);
    await recorder.call("mail.send", { to: "a@example.com", text: "[redacted] stays in the ticket" });
    await save({ id: "a", credit: 1, password: "hunter2" });
    expect(world.sent).toHaveLength(2);
    const trace = recorder.trace({ name: "x", task: "save it", source: "test", model: "test", startedAt: 0, finalText: "Saved." });
    expect(trace.calls.map((call) => (call.args as { password?: string }).password)).toEqual(["[redacted A]", undefined, "[redacted B]"]);
    expect(JSON.stringify(trace)).not.toContain("hunter2");
  });
});

it("a script with no secret is judged as before", async () => {
  const bench = await open();
  await activate(bench, SOURCE);
  expect(await runOnce(bench)).toMatchObject({ status: "completed" });
  await bench.project.close();
});
