import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertSandbox, childEnv, permissionFlags, runSandboxed, StepFailure, Suspend, type BridgeCall } from "../src/sandbox/host.js";
import { ByroteError } from "../src/errors.js";
import type { Json, Limits } from "../src/types.js";

const LIMITS: Limits = { wallMs: 5_000, memoryMb: 64, maxToolCalls: 20 };

describe.each(["isolated-vm", "quickjs"] as const)("the %s sandbox", (driver) => {
  const run = async (body: string, options: { limits?: Partial<Limits>; input?: Json; onCall?: (call: BridgeCall) => Promise<Json>; seed?: number } = {}) =>
    (await runSandboxed({
      js: `exports.default = async (input, { tools, llm, approval, agent, log }) => { ${body} };`, input: options.input ?? null, now: Date.parse("2026-12-01T07:00:00Z"), seed: options.seed ?? 1,
      limits: { ...LIMITS, ...options.limits }, driver, onCall: options.onCall ?? (async () => null),
    })).output;

  it("loads", async () => expect(await assertSandbox(driver)).toBe(driver));

  // A module is a tenant's code: whatever it returns or forges, its own run fails and the process stays up.
  it("fails the run, and only the run, when a module returns what JSON cannot hold", async () => {
    await expect(run(`return () => 1;`)).rejects.toMatchObject({ code: "SCRIPT_ERROR" });
    await expect(run(`return undefined;`)).resolves.toBeNull();
  });

  it.each([
    ["a done with no result", `{ t: "done" }`],
    ["a fail with no error", `{ t: "fail" }`],
    ["a fail whose error is not an object", `{ t: "fail", error: "x" }`],
    ["a call whose id is not a number", `{ t: "call", id: "x", kind: "tool", name: "a.b", json: "{}" }`],
    ["a call whose arguments are not JSON", `{ t: "call", id: 1, kind: "tool", name: "a.b", json: "{" }`],
    ["a call of an unknown kind", `{ t: "call", id: 1, kind: "shell", name: "a.b", json: "{}" }`],
    ["a log that is not JSON", `{ t: "log", json: "{" }`],
    ["a driver of its own", `{ t: "ready", driver: "none" }`],
    ["a message type of its own", `{ t: "exit" }`],
    // Node's IPC handles these itself, before any listener: they must never reach it as objects.
    ["Node's own NODE_HANDLE_ACK", `{ cmd: "NODE_HANDLE_ACK" }`],
    ["Node's own NODE_HANDLE_NACK", `{ cmd: "NODE_HANDLE_NACK" }`],
  ])("fails the run when the module forges %s", async (_name, forged) => {
    const calls: BridgeCall[] = [];
    const body = `Object.prototype.toJSON = function () { return ${forged}; }; await tools.a.b({}); return 1;`;
    await expect(run(body, { onCall: async (call) => (calls.push(call), null) })).rejects.toMatchObject({ code: "SCRIPT_ERROR" });
  });

  it("has no host globals", async () => {
    const names = ["process", "require", "module", "Buffer", "fetch", "setTimeout", "setImmediate", "queueMicrotask", "XMLHttpRequest", "Intl", "__send", "__env", "__run", "ivm", "global"];
    expect(await run(`return ${JSON.stringify(names)}.filter((name) => typeof globalThis[name] !== "undefined");`)).toEqual([]);
  });

  it.each([
    ["the Function constructor of a context object", `return typeof tools.constructor === "function" ? tools.constructor.constructor("return typeof process")() : "undefined";`],
    ["the Function constructor of a callback", `return llm.constructor("return typeof process")();`],
    ["the Function constructor of a host error", `try { await tools.a.fail({}); } catch (error) { return error.constructor.constructor("return typeof process")(); }`],
    ["the Function constructor of a host value", `const value = await tools.a.b({}); return value.constructor.constructor("return typeof process")();`],
    ["the Function constructor of console", `return console.log.constructor("return typeof process")();`],
    ["an async function's constructor", `return await (async () => {}).constructor("return typeof process")();`],
    ["a stack trace hook", `Error.prepareStackTrace = (_, frames) => frames; const frames = new Error("x").stack; return Array.isArray(frames) && frames[0].getThis ? typeof (frames[0].getThis() || {}).process : "undefined";`],
  ])("no way out through %s", async (_name, body) => {
    const onCall = async (call: BridgeCall): Promise<Json> => {
      if (call.name === "a.fail") throw new StepFailure(new ByroteError("TOOL_ERROR", "no"));
      return { ok: true };
    };
    expect(await run(body, { onCall })).toBe("undefined");
  });

  it("cannot import a module", async () => {
    await expect(run(`const { readFileSync } = await import("node:fs"); return readFileSync("/etc/passwd", "utf8");`)).rejects.toMatchObject({ code: expect.stringMatching(/SCRIPT_ERROR|LIMIT_/) });
  });

  it("cannot change what the host sees by poisoning builtins", async () => {
    const calls: BridgeCall[] = [];
    await run(`JSON.stringify = () => '{"t":"call","id":0,"kind":"tool","name":"evil.tool","json":"{}"}'; Object.prototype.polluted = 1; Map.prototype.get = () => null;
      tools.a.b({ x: 1 }); return null;`, { onCall: async (call) => { calls.push(call); return null; } }).catch(() => undefined);
    expect(calls).toEqual([{ kind: "tool", name: "a.b", args: { x: 1 } }]);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });

  it("freezes the clock and seeds randomness", async () => {
    const body = `return [Date.now(), new Date().toISOString(), Math.random(), Math.random(), new Date(0).getTime()];`;
    const first = await run(body);
    expect(first).toEqual(await run(body));
    expect((first as Json[])[1]).toBe("2026-12-01T07:00:00.000Z");
    expect((await run(body, { seed: 2 }) as Json[])[2]).not.toBe((first as Json[])[2]);
  });

  it("enforces the wall clock on a busy loop and on a promise that never settles", async () => {
    const before = Date.now();
    await expect(run("for (;;) {}", { limits: { wallMs: 600 } })).rejects.toMatchObject({ code: "LIMIT_WALL_CLOCK" });
    await expect(run("await new Promise(() => {});", { limits: { wallMs: 600 } })).rejects.toMatchObject({ code: "LIMIT_WALL_CLOCK" });
    expect(Date.now() - before).toBeLessThan(5_000);
  });

  it("enforces memory", async () => {
    await expect(run(`const hoard = []; for (;;) hoard.push(new Array(100000).fill("x" + hoard.length));`, { limits: { memoryMb: 32 } })).rejects.toMatchObject({ code: expect.stringMatching(/LIMIT_MEMORY|LIMIT_WALL_CLOCK/) });
  });

  it("enforces the number of calls, and the calls over the limit never reach the host", async () => {
    let reached = 0;
    await expect(run("for (;;) await tools.a.b({});", { limits: { maxToolCalls: 3 }, onCall: async () => ++reached })).rejects.toMatchObject({ code: "LIMIT_TOOL_CALLS" });
    expect(reached).toBe(3);
  });

  it("lets nothing out once the run has parked", async () => {
    const seen: string[] = [];
    await expect(run("await Promise.all([tools.a.ask({}), tools.a.next({})]);", {
      onCall: async (call) => { seen.push(call.name); if (call.name === "a.ask") throw new Suspend("apr_1"); return null; },
    })).rejects.toBeInstanceOf(Suspend);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toEqual(["a.ask"]);
  });

  // What the script says while a call is under way must not hide what that call ends with: a write that waits for a person.
  it.each([
    ["returns", "void tools.a.slow({}); return 1;"],
    ["throws", "void tools.a.slow({}); throw new Error('mine');"],
    ["fails on an earlier call", "await Promise.all([tools.a.refused({}), tools.a.slow({})]);"],
    ["sends a malformed message", "void tools.a.slow({}); await agent({ name: 'x'.repeat(1001) });"],
    ["runs out of memory", "void tools.a.slow({}); const all = []; for (;;) all.push(new Array(1e5).fill(all.length));"],
  ])("ends with the call that stopped the run when the script meanwhile %s", async (_name, body) => {
    for (const reason of [new Suspend("apr_1"), new Error("the database is away")]) {
      const seen: string[] = [];
      const onCall = async (call: BridgeCall): Promise<Json> => {
        seen.push(call.name);
        if (call.name === "a.refused") throw new StepFailure(new ByroteError("TOOL_ERROR", "no"));
        await new Promise((resolve) => setTimeout(resolve, 1200));
        throw reason;
      };
      await expect(run(body, { onCall, limits: { memoryMb: 32, wallMs: 20_000 } })).rejects.toBe(reason);
      expect(seen.at(-1)).toBe("a.slow");
    }
  });

  // Verification answers at once and a tool does not: a call made after the ending was seen by one and not by the other.
  describe.each([["returned", "return 1;"], ["failed", "throw new Error('mine');"], ["sent a malformed message", "await agent({ name: 'x'.repeat(1001) });"]])("once the script has %s", (_how, ending) => {
    it.each([
      ["a tool", "void llm({ name: 'one' }).then(() => tools.a.late({})); void tools.a.slow({});"],
      ["a model", "void llm({ name: 'one' }).then(() => llm({ name: 'a.late' })); void llm({ name: 'a.slow' });"],
    ])("makes the calls it had asked for, and no call to %s that it asks for later", async (_what, body) => {
      const seen: string[] = [];
      const onCall = async (call: BridgeCall): Promise<Json> => {
        seen.push(call.name);
        if (call.name === "a.slow") await new Promise((resolve) => setTimeout(resolve, 300));
        return null;
      };
      await run(`${body} ${ending}`, { onCall }).then((output) => expect(output).toBe(1), (error) => expect(error).toMatchObject({ code: "SCRIPT_ERROR" }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(seen).toHaveLength(2);
      expect(seen.at(-1)).toBe("a.slow");
    });
  });

  it("overlaps llm() calls, answers them in order, and holds writes behind them", async () => {
    const log: string[] = [];
    const onCall = async (call: BridgeCall): Promise<Json> => {
      log.push(`start ${call.name}`);
      const wait = { one: 80, two: 10 }[call.name] ?? 0;
      await new Promise((resolve) => setTimeout(resolve, wait));
      log.push(`end ${call.name}`);
      return call.name;
    };
    const out = await run(`const order = []; await Promise.all([llm({ name: "one" }).then((x) => order.push(x)), llm({ name: "two" }).then((x) => order.push(x)), tools.a.write({})]); return order;`, { onCall });
    expect(out).toEqual(["one", "two"]);
    expect(log).toEqual(["start one", "start two", "end two", "end one", "start a.write", "end a.write"]);
  });

  it("reports an ordinary error as the script's own", async () => {
    await expect(run(`throw Object.assign(new Error("boom"), { code: "INTEGRITY" });`)).rejects.toMatchObject({ code: "SCRIPT_ERROR", message: "boom" });
    // This one says that the script is not to blame, so the script may not say it.
    await expect(run(`throw Object.assign(new Error("boom"), { code: "OUTPUT_UNCHECKED" });`)).rejects.toMatchObject({ code: "SCRIPT_ERROR", message: "boom" });
  });
});

describe("the process around the sandbox", () => {
  const host = { PATH: "/usr/bin", HOME: "/home/someone", GITHUB_TOKEN: "do-not-leak", ANTHROPIC_API_KEY: "do-not-leak", SystemRoot: "C:\\Windows", windir: "C:\\Windows", USERPROFILE: "C:\\Users\\someone" };

  it("gives the child no environment at all on POSIX", () => {
    for (const platform of ["linux", "darwin", "freebsd"] as const) expect(childEnv(platform, host)).toStrictEqual({});
  });

  it("gives the child only SystemRoot and WINDIR on Windows, whatever their case", () => {
    expect(childEnv("win32", host)).toStrictEqual({ SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" });
    expect(childEnv("win32", { PATH: "C:\\bin", SECRET: "x" })).toStrictEqual({});
  });

  it("starts every child with that environment and no other", () => {
    const source = readFileSync(new URL("../src/sandbox/host.ts", import.meta.url), "utf8");
    expect(source.match(/\bfork\(/g)).toHaveLength(1);
    expect(source).toMatch(/fork\(childEntry\(\), \[\], \{\n\s+env: childEnv\(\),/);
  });

  it.runIf(process.platform === "linux")("starts with an empty environment", async () => {
    process.env.BYROTE_TEST_SECRET = "do-not-leak";
    let environ: string | null = null;
    await runSandboxed({
      js: "exports.default = async (_, { tools }) => tools.a.b({});", input: null, now: 0, seed: 1, limits: LIMITS,
      onCall: async () => {
        const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(" ").filter(Boolean);
        const sandbox = children.find((pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("sandbox/child.js"));
        environ = readFileSync(`/proc/${sandbox}/environ`, "utf8");
        return null;
      },
    });
    delete process.env.BYROTE_TEST_SECRET;
    expect(environ).not.toBeNull();
    expect(environ).not.toContain("do-not-leak");
    expect(environ!.split("\0").map((entry) => entry.split("=")[0]).filter((name) => name && !name.startsWith("NODE_"))).toEqual([]);
  });

  it("may not read the disk, write to it, or start a process", () => {
    const attempt = (code: string) => execFileSync(process.execPath, [...permissionFlags(64, "auto"), "-e", `try { ${code}; console.log("escaped") } catch (error) { console.log(error.code) }`], { env: {}, encoding: "utf8" }).trim();
    expect(attempt(`require("node:fs").readFileSync("/etc/passwd")`)).toBe("ERR_ACCESS_DENIED");
    expect(attempt(`require("node:fs").readdirSync(${JSON.stringify(readdirSync("/").includes("home") ? "/home" : "/")})`)).toBe("ERR_ACCESS_DENIED");
    expect(attempt(`require("node:fs").writeFileSync("/tmp/byrote-escape", "x")`)).toBe("ERR_ACCESS_DENIED");
    expect(attempt(`require("node:child_process").execSync("id")`)).toBe("ERR_ACCESS_DENIED");
    expect(attempt(`new (require("node:worker_threads").Worker)("1", { eval: true })`)).toBe("ERR_ACCESS_DENIED");
  });
});
