import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signature } from "../src/canonical.js";
import { authorize, checkPolicy, evaluate, globMatch, Permit, redeem, type PolicyContext } from "../src/policy.js";
import { guarded } from "../src/mcp/transport.js";
import type { Json, PolicyEffect, PolicyRule } from "../src/types.js";
import { Recorder } from "./api.js";
import { activate, open, runOnce, SOURCE, stubProvider, traceOf, until, World, type Bench } from "./helpers.js";

const context = (rules: PolicyRule[], granted: string[] | null = null): PolicyContext => ({ policy: { rules }, granted: granted && new Set(granted) });
const send = (args: Json, rules: PolicyRule[], ctx: Partial<PolicyContext> = {}) =>
  evaluate({ tool: "bank.transfer", args, effect: "write" }, { ...context(rules), ...ctx }).effect;

describe("the policy function", () => {
  // A policy can come from a database row or an old file that was never checked: it fails closed whatever it says.
  it.each([["Deny"], ["block"], ["DENY"], [undefined], [null], [""], [1]])("treats a rule whose effect is %j as deny, and mints no permit", (effect) => {
    const rules = [{ tool: "bank.*", effect } as unknown as PolicyRule];
    expect(send({}, rules)).toBe("deny");
    expect(authorize({ tool: "bank.transfer", args: {}, effect: "read" }, context(rules)).effect).toBe("deny");
    const pinned = authorize({ tool: "bank.transfer", args: {}, effect: "read" }, { ...context([{ tool: "*", effect: "allow" }]), pinned: rules });
    expect(pinned.effect).toBe("deny");
  });
  it("treats a default other than allow, ask or deny as deny", () => {
    const policy = { rules: [], defaults: { read: "Allow", write: "yes" } } as unknown as PolicyContext["policy"];
    expect(authorize({ tool: "a.b", args: {}, effect: "read" }, { policy, granted: null }).effect).toBe("deny");
    expect(authorize({ tool: "a.b", args: {}, effect: "write" }, { policy, granted: null }).effect).toBe("deny");
  });
  it("refuses a policy with an unknown effect or matcher key, and names the rule", () => {
    const bad: [unknown, RegExp][] = [
      [{ rules: [{ tool: "bank.transfer", effect: "Deny" }] }, /rule 1 \(bank.transfer\) has effect "Deny"/],
      [{ rules: [{ tool: "a.b", effect: "allow" }, { tool: "bank.*" }] }, /rule 2 \(bank.\*\) has effect missing/],
      [{ rules: [{ tool: "bank.*", effect: "deny", args: { amount: { gte: 1, max: 5 } } }] }, /rule 1 \(bank.\*\), argument amount: unknown matcher "max"/],
      [{ rules: [{ tool: "bank.*", effect: "deny", args: { path: { not: { match: "^/" } } } }] }, /inside not: unknown matcher "match"/],
      [{ rules: [{ tool: "bank.*", effect: "deny", args: { path: {} } }] }, /empty matcher/],
      [{ rules: [{ tool: "bank.*", effect: "deny", args: { path: { matches: "(" } } }] }, /not a valid regular expression/],
      [{ rules: [{ tool: "bank.*", effect: "deny", when: "always" }] }, /unknown key "when"/],
      [{ rules: [{ effect: "deny" }] }, /rule 1 needs a tool/],
      [{ defaults: { write: "block" } }, /default for write has effect "block"/],
      [{ rules: { tool: "*" } }, /rules must be a list/],
    ];
    for (const [policy, message] of bad) expect(() => checkPolicy(policy), JSON.stringify(policy)).toThrow(message);
    expect(() => checkPolicy({ rules: [{ tool: "*", effect: "ask", args: { a: { not: { in: [1] } }, b: { equals: {} }, c: 3 } }], defaults: { read: "allow", write: "deny" } })).not.toThrow();
  });
  it("allows reads and asks about writes when no rule matches", () => {
    expect(evaluate({ tool: "a.b", args: {}, effect: "read" }, context([])).effect).toBe("allow");
    expect(evaluate({ tool: "a.b", args: {}, effect: "write" }, context([])).effect).toBe("ask");
  });
  it("applies the strictest matching rule, in any order", () => {
    const rules: PolicyRule[] = [{ tool: "bank.*", effect: "allow" }, { tool: "bank.transfer", effect: "ask", args: { amount: { gt: 100 } } }, { tool: "*", effect: "deny", args: { "to.country": "KP" } }];
    for (const order of [rules, [...rules].reverse()]) {
      expect(send({ amount: 5 }, order)).toBe("allow");
      expect(send({ amount: 500 }, order)).toBe("ask");
      expect(send({ amount: 5, to: { country: "KP" } }, order)).toBe("deny");
    }
  });
  it("matches arguments by value, list, pattern and range, and a missing argument matches nothing", () => {
    const rule = (args: PolicyRule["args"]): PolicyRule[] => [{ tool: "*", effect: "deny", args: args! }, { tool: "*", effect: "allow" }];
    expect(send({ c: "#ops" }, rule({ c: { in: ["#ops", "#x"] } }))).toBe("deny");
    expect(send({ c: "#opsy" }, rule({ c: { matches: "^#ops$" } }))).toBe("allow");
    expect(send({ n: "500" }, rule({ n: { gt: 100 } }))).toBe("allow");
    expect(send({}, rule({ n: { lt: 100 } }))).toBe("allow");
    expect(send({}, rule({ n: null }))).toBe("allow");
  });
  it("supports a \"not\" matcher for deny and allow rules without matching missing arguments", () => {
    const denyOutsideReports: PolicyRule[] = [
      { tool: "*", effect: "allow" },
      { tool: "bank.transfer", effect: "deny", args: { path: { not: { matches: "^/srv/reports/" } } } },
    ];
    expect(send({ path: "/srv/reports/q4.csv" }, denyOutsideReports)).toBe("allow");
    expect(send({ path: "/etc/passwd" }, denyOutsideReports)).toBe("deny");
    expect(send({ path: null }, denyOutsideReports)).toBe("deny");
    expect(send({}, denyOutsideReports)).toBe("allow");

    const allowExceptEtc: PolicyRule[] = [
      { tool: "bank.transfer", effect: "allow", args: { path: { not: { matches: "^/etc/" } } } },
    ];
    expect(send({ path: "/srv/reports/q4.csv" }, allowExceptEtc)).toBe("allow");
    expect(send({ path: "/etc/passwd" }, allowExceptEtc)).toBe("ask");
    expect(send({}, allowExceptEtc)).toBe("ask");

    const combined: PolicyRule[] = [
      { tool: "bank.transfer", effect: "allow", args: { path: { matches: "^/srv/reports/", not: { matches: "\\.\\." } } } },
    ];
    expect(send({ path: "/srv/reports/q4.csv" }, combined)).toBe("allow");
    expect(send({ path: "/srv/reports/../secret" }, combined)).toBe("ask");
  });
  it("denies a tool the version was not granted, whatever the rules say", () => {
    expect(evaluate({ tool: "a.c", args: {}, effect: "read" }, context([{ tool: "*", effect: "allow" }], ["a.b"])).effect).toBe("deny");
  });
  it("lets a version tighten the host's policy, never loosen it", () => {
    expect(send({}, [{ tool: "*", effect: "allow" }], { pinned: [{ tool: "*", effect: "ask" }] })).toBe("ask");
    expect(send({}, [{ tool: "*", effect: "deny" }], { pinned: [{ tool: "*", effect: "allow" }] })).toBe("deny");
  });
  it("treats dots and other punctuation in a glob literally", () => {
    expect(globMatch("a.*", "a.b")).toBe(true);
    expect(globMatch("a.b", "axb")).toBe(false);
    expect(globMatch("a", "a.b")).toBe(false);
  });
  it("accepts an approval only for the exact arguments that were shown", () => {
    const call = { tool: "bank.transfer", effect: "write" as const };
    const approval = { status: "approved" as const, sig: signature("bank.transfer", { amount: 5 }) };
    expect(authorize({ ...call, args: { amount: 5 } }, context([]), approval).effect).toBe("allow");
    expect(authorize({ ...call, args: { amount: 6 } }, context([]), approval).effect).toBe("ask");
    expect(authorize({ ...call, args: { amount: 5 } }, context([]), { ...approval, status: "pending" }).effect).toBe("ask");
    expect(authorize({ ...call, args: { amount: 5 } }, context([{ tool: "*", effect: "deny" }]), approval).effect).toBe("deny");
  });
});

describe("permits", () => {
  const args = { amount: 5 };
  const mint = () => {
    const decision = authorize({ tool: "bank.transfer", args, effect: "write" }, context([{ tool: "*", effect: "allow" }]));
    if (decision.effect !== "allow") throw new Error("expected a permit");
    return decision.permit;
  };
  it("work once, for one call", () => {
    const permit = mint();
    expect(redeem(permit, "bank.transfer", args)).toBe(true);
    expect(redeem(permit, "bank.transfer", args)).toBe(false);
    expect(redeem(mint(), "bank.transfer", { amount: 6 })).toBe(false);
    expect(redeem(mint(), "bank.close", args)).toBe(false);
  });
  it("cannot be forged, copied or cloned", async () => {
    const real = mint();
    const forgeries = [new Permit(real.sig), { ...real }, structuredClone({ sig: real.sig }), Object.assign(Object.create(Permit.prototype) as Permit, { sig: real.sig })];
    let sent = 0;
    const transport = guarded([{ name: "bank.transfer", server: "bank", tool: "transfer", effect: "write", idempotent: false, inputSchema: {} }], async () => ++sent);
    for (const permit of [...forgeries, null, undefined]) {
      await expect(transport.invoke(permit as Permit, "bank.transfer", args)).rejects.toThrow(/permit|WeakSet/);
    }
    expect(sent).toBe(0);
    await transport.invoke(real, "bank.transfer", args);
    expect(sent).toBe(1);
  });
});

describe("there is no second door", () => {
  const src = join(import.meta.dirname, "../src");
  // readdirSync gives "mcp\\transport.ts" on Windows; the expectations below use "/".
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts")).map((file) => ({ file: file.split(sep).join("/"), text: readFileSync(join(src, file), "utf8") }));
  const having = (pattern: RegExp) => files.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

  it("only the transport can call a tool server", () => {
    expect(having(/\.callTool\(/)).toEqual(["mcp/transport.ts"]);
    expect(having(/@modelcontextprotocol\/client/)).toEqual(["mcp/transport.ts"]);
  });
  it("only the policy can mint a permit", () => {
    expect(having(/new Permit\(/)).toEqual(["policy.ts"]);
    expect(having(/minted\.add\(/)).toEqual(["policy.ts"]);
    expect(files.find(({ file }) => file === "policy.ts")!.text.match(/minted\.add\(/g)).toHaveLength(1);
  });
  it("every caller of the transport asks the policy in the same file", () => {
    const callers = having(/\.invoke\(/);
    expect(callers).toEqual(["engine/runtime.ts", "mcp/transport.ts", "record/code-first.ts", "record/recorder.ts", "triggers/worker.ts", "verify/verify.ts"]);
    for (const { file, text } of files) if (callers.includes(file) && file !== "mcp/transport.ts") expect(text, file).toMatch(/authorize\(/);
    // combine() hands the permit it was given to the source that offers the tool, which redeems it. It mints nothing.
    const forwarded = files.find(({ file }) => file === "mcp/transport.ts")!.text.match(/\.invoke\([^)]*/g);
    expect(forwarded).toEqual([".invoke(permit, name, args, options"]);
  });
});

describe("a script cannot get past the policy", () => {
  let bench: Bench;
  afterEach(async () => {
    await bench?.project.close();
    bench = undefined!;
  });
  const askAppend = { policy: { rules: [{ tool: "*", effect: "allow" as const }, { tool: "sheet.append", effect: "ask" as const }] } };

  it('"ask" sends nothing until a person approves, then sends exactly once', async () => {
    bench = await open({ config: askAppend });
    await activate(bench);
    let run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    expect(bench.world.writes).toEqual([]);

    const runtime = await bench.project.runtime();
    for (const expected of [1, 2]) {
      const [approval] = await bench.project.store.listApprovals({ kind: "tool", status: "pending" });
      expect(approval!.details).toMatchObject({ args: { id: expected === 1 ? "a" : "b" } });
      await runtime.decide(approval!.id, { approved: true, by: "Ada" });
      run = await until(async () => { const now = await bench.project.store.getRun(run.id); return now!.status !== "running" && (await bench.world.writes.length) === expected && now; }, "the approved write");
    }
    expect((await runtime.wait(run.id)).status).toBe("completed");
    expect(bench.world.writes).toHaveLength(2);
  });

  it("a rejection sends nothing and fails the run", async () => {
    bench = await open({ config: askAppend });
    await activate(bench);
    const run = await runOnce(bench);
    const [approval] = await bench.project.store.listApprovals({ kind: "tool", status: "pending" });
    const runtime = await bench.project.runtime();
    await runtime.decide(approval!.id, { approved: false, by: "Ada", note: "wrong month" });
    const ended = await until(async () => { const now = await bench.project.store.getRun(run.id); return now!.status === "failed" && now; }, "the failure");
    expect(ended.error).toMatchObject({ code: "APPROVAL_REJECTED", step: "sheet.append" });
    expect(bench.world.writes).toEqual([]);
  });

  it("writes issued together are still held one by one", async () => {
    bench = await open({ config: askAppend });
    await activate(bench, SOURCE.replace("for (const item of items) await tools.sheet.append({ id: item.id, euros: item.cents / 100 });",
      "await Promise.all(items.map((item) => tools.sheet.append({ id: item.id, euros: item.cents / 100 })));"));
    expect((await runOnce(bench)).status).toBe("waiting");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(bench.world.writes).toEqual([]);
  });

  it("a write the script did not wait for still waits for a person, and is made after the yes", async () => {
    bench = await open({ config: askAppend });
    await activate(bench, SOURCE.replace("await tools.sheet.append(", "void tools.sheet.append("));
    bench.world.items = [{ id: "b", cents: 3450 }];
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    const [approval] = await bench.project.store.listApprovals({ status: "pending" });
    await (await bench.project.runtime()).decide(approval!.id, { approved: true, by: "Ada" });
    await until(async () => (await bench.project.store.getRun(run.id))!.status === "completed", "the run to end");
    expect(bench.world.writes.map((write) => write.args)).toEqual([{ id: "b", euros: 34.5 }]);
  });

  it("a script that swallows a denial still sends nothing", async () => {
    bench = await open();
    await activate(bench, SOURCE.replace("await tools.sheet.append({ id: item.id, euros: item.cents / 100 })",
      "await tools.sheet.append({ id: item.id, euros: item.cents / 100 }).catch(() => null)"));
    bench.project.config.policy.rules.push({ tool: "sheet.*", effect: "deny" });
    const run = await runOnce(bench);
    expect(run.status).toBe("completed");
    expect(bench.world.writes).toEqual([]);
    expect((await bench.project.store.listSteps(run.id)).filter((step) => step.error?.code === "POLICY_DENIED")).toHaveLength(2);
  });

  it("an agent() step is held to the same policy and the same tools", async () => {
    const refused: string[] = [];
    const provider = stubProvider([], async ({ call, tools }) => {
      expect(tools.map((tool) => tool.name)).toEqual(["shop.list", "sheet.append"]);
      for (const [name, args] of [["sheet.append", { id: "x", euros: 1 }], ["mail.send", { to: "x", text: "y" }]] as const) {
        await call(name, args).catch((error: Error) => refused.push(error.message));
      }
      return { text: "stopped", json: null, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, durationMs: 1, model: "stub", turns: 1 };
    });
    bench = await open({ provider });
    await activate(bench, SOURCE.replace("return {", 'await agent({ name: "rest", task: "Finish it" });\n  return {').replace("{ tools }", "{ tools, agent }"));
    bench.project.config.policy.rules.push({ tool: "sheet.append", effect: "ask", args: { id: "x" } });
    expect((await runOnce(bench)).status).toBe("completed");
    expect(refused).toEqual([expect.stringContaining("needs a person's approval"), expect.stringContaining("not in this version's permissions")]);
    expect(bench.world.writes.map((call) => (call.args as { id: string }).id)).toEqual(["a", "b"]);
  });

  it("recording asks too: no answer means no write", async () => {
    const world = new World();
    const asked: string[] = [];
    const recorder = new Recorder(world.transport, { policy: { rules: [] } }, async (tool) => { asked.push(tool); return false; });
    await recorder.call("shop.list", {});
    await expect(recorder.call("mail.send", { to: "x", text: "y" })).rejects.toThrow(/not allowed/);
    expect(asked).toEqual(["mail.send"]);
    expect(world.writes).toEqual([]);
  });

  it("holds for 300 random policies: whatever left was allowed, or approved", async () => {
    let state = 7;
    const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const effects: PolicyEffect[] = ["allow", "ask", "deny"];
    const outcomes = new Set<string>();
    for (let round = 0; round < 300; round++) {
      const rules = Array.from({ length: Math.floor(random() * 4) }, (): PolicyRule => ({
        tool: pick(["*", "sheet.*", "sheet.append", "mail.*", "shop.list"]), effect: pick(effects), ...(random() < 0.4 ? { args: { id: pick(["a", "b"]) } } : {}),
      }));
      const world = new World();
      const yes = random() < 0.5;
      const recorder = new Recorder(world.transport, { policy: { rules } }, async () => yes);
      const tool = pick(["sheet.append", "shop.list", "mail.send"]);
      const args: Json = tool === "shop.list" ? {} : tool === "mail.send" ? { to: "x", text: "y" } : { id: pick(["a", "b"]), euros: 1 };
      await recorder.call(tool, args).catch(() => undefined);
      const verdict = evaluate({ tool, args, effect: tool === "shop.list" ? "read" : "write" }, context(rules)).effect;
      outcomes.add(`${verdict}/${yes}`);
      expect(world.sent.length).toBe(verdict === "allow" || (verdict === "ask" && yes) ? 1 : 0);
    }
    expect(outcomes.size).toBe(6);
  });
});

it("a trace with an unapproved tool never grants it", async () => {
  const world = new World();
  const trace = traceOf(world, [["shop.list", {}]]);
  trace.calls.push({ seq: 1, tool: "mail.send", effect: "write", args: {}, error: "not allowed", startedAt: 0, durationMs: 0 });
  const { pinTools } = await import("./api.js");
  expect(pinTools(trace).map((tool) => tool.name)).toEqual(["shop.list"]);
});
