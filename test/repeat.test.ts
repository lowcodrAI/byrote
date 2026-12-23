import { afterEach, describe, expect, it } from "vitest";
import { ByroteError, ToolFailure, type Json } from "./api.js";
import { activate, answer, DATABASES, open, question, rowOf as row, runOnce, SOURCE, stubAgent as agent, tenant, traceOf, WITH_AGENT, type Bench } from "./helpers.js";
import { signature } from "../src/canonical.js";
import { Store } from "../src/store.js";

/** Tries a write a second time when the first try failed, as a careful script would. */
const RETRY = SOURCE.replace(
  "for (const item of items) await tools.sheet.append({ id: item.id, euros: item.cents / 100 });",
  `for (const item of items) {
    const row = { id: item.id, euros: item.cents / 100 };
    try {
      await tools.sheet.append(row);
    } catch {
      await tools.sheet.append(row);
    }
  }`,
);
describe.each(DATABASES)("a write that failed and comes again in the same run, on %s", (database) => {
  let bench: Bench;
  afterEach(() => bench.project.close());

  /** The tool makes its write, then fails `times` times for this row. */
  const writesThenFails = (id: string, times = 1, failure: () => Error = () => new ToolFailure("the connection to the sheet was reset")) => {
    const answerOf = bench.world.answer.bind(bench.world);
    bench.world.answer = (name) => {
      if (name.startsWith("sheet.") && row(bench.world.sent.at(-1)!.args) === id && times-- > 0) throw failure();
      return answerOf(name);
    };
  };
  const rows = () => bench.world.writes.map((write) => row(write.args));

  it("waits for a person, who can say that it was made", async () => {
    bench = await open({ database });
    await activate(bench, RETRY);
    writesThenFails("a");
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    expect(rows()).toEqual(["a"]);
    const asked = await question(bench);
    expect(asked).toMatchObject({ kind: "in_doubt", title: "Did sheet.append happen?", details: { args: { id: "a", euros: 12 } } });
    expect((asked.details as { reason: string }).reason).toContain("the connection to the sheet was reset");

    expect((await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } })).status).toBe("completed");
    expect(rows()).toEqual(["a", "b"]);
  });

  it("goes out again when the person says so, and is asked about again if it fails again", async () => {
    bench = await open({ database });
    await activate(bench, RETRY.replace("} catch {\n      await tools.sheet.append(row);", "} catch {\n      try { await tools.sheet.append(row); } catch { await tools.sheet.append(row); }"));
    writesThenFails("a", 2);
    // The same row once more at the end, on purpose: the person's answer settled what came before.
    bench.world.items.push({ id: "a", cents: 1200 });
    const run = await runOnce(bench);
    expect(rows()).toEqual(["a"]);
    expect((await answer(bench, run, { approved: true })).status).toBe("waiting");
    expect(rows()).toEqual(["a", "a"]);
    expect((await answer(bench, run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["a", "a", "a", "b", "a"]);
    // A tool that is not marked idempotent is not promised a key it has seen before.
    expect(new Set(bench.world.writes.map((write) => write.key)).size).toBe(5);
  });

  it("is not made by an agent either when the person says no", async () => {
    let rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": "agent" } }, provider: agent(async () => { rounds++; return "should not run"; }) });
    await activate(bench, RETRY);
    writesThenFails("a");
    const run = await answer(bench, await runOnce(bench), { approved: false });
    expect([run.status, run.error?.code, run.fallback, rounds]).toEqual(["failed", "APPROVAL_REJECTED", null, 0]);
    expect(rows()).toEqual(["a"]);
  });

  it("is asked about each time it comes again after a no", async () => {
    bench = await open({ database });
    await activate(bench, RETRY);
    // No answer came back the first time, so the no is all there is to go by.
    writesThenFails("a", 1, () => new Error("socket hang up"));
    const run = await runOnce(bench);
    expect((await answer(bench, run, { approved: false })).status).toBe("waiting");
    expect((await question(bench)).details).toMatchObject({ reason: expect.stringContaining("rejected by Ada") });
    expect((await answer(bench, run, { approved: false })).error?.code).toBe("APPROVAL_REJECTED");
    expect(rows()).toEqual(["a"]);
  });

  it("is one question, about the write and its doubt, when the policy asks before each write", async () => {
    bench = await open({ database, config: { policy: { rules: [{ tool: "sheet.append", effect: "ask" }] } } });
    await activate(bench, RETRY);
    writesThenFails("a");
    bench.world.items.pop();
    let run = await runOnce(bench);
    // A no to the first try: it never left, so the second is the policy's question again.
    await answer(bench, run, { approved: false });
    expect([(await question(bench)).kind, rows()]).toEqual(["tool", []]);
    await answer(bench, run, { approved: false });

    run = await runOnce(bench);
    expect([(await question(bench)).kind, rows()]).toEqual(["tool", []]);
    expect((await answer(bench, run, { approved: true })).status).toBe("waiting");
    // The yes was to the first try. It says nothing about what became of it.
    expect([(await question(bench)).kind, rows()]).toEqual(["in_doubt", ["a"]]);
    expect((await answer(bench, run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["a", "a"]);
  });

  it("is refused, not asked about, when the policy denies it by then", async () => {
    bench = await open({ database });
    await activate(bench, RETRY);
    writesThenFails("a");
    const answerOf = bench.world.answer;
    bench.world.answer = (name) => {
      if (name === "sheet.append") bench.project.config.policy.rules.unshift({ tool: "sheet.append", effect: "deny" });
      return answerOf(name);
    };
    expect((await runOnce(bench)).error?.code).toBe("POLICY_DENIED");
    expect(rows()).toEqual(["a"]);
  });

  it("is not asked about when it is another write, was never sent, or its source says that nothing happened", async () => {
    bench = await open({ database });
    await activate(bench, RETRY.replace("} catch {\n      await tools.sheet.append(row);", "} catch {\n      await tools.sheet.append(row.id === \"b\" ? { ...row, euros: 35 } : row);"));
    const failures: Record<string, Error> = {
      a: new ToolFailure("the month is closed", undefined, true), b: new ToolFailure("35 at least"), c: new ByroteError("TOOL_UNAVAILABLE", "not connected"),
    };
    bench.world.items.push({ id: "c", cents: 100 });
    bench.world.before = (tool, args) => {
      const failure = tool === "sheet.append" ? failures[row(args)] : undefined;
      if (!failure) return;
      delete failures[row(args)];
      throw failure;
    };
    expect((await runOnce(bench)).status).toBe("completed");
    expect(bench.world.writes.map((write) => write.args)).toEqual([{ id: "a", euros: 12 }, { id: "b", euros: 35 }, { id: "c", euros: 1 }]);
  });


  it("waits for a person when the agent that takes over makes it", async () => {
    bench = await open({
      database, config: { onFailure: { "*": "agent" } },
      provider: agent(async (request) => {
        await request.call("sheet.append", { id: "a", euros: 12 });
        await request.call("sheet.append", { id: "b", euros: 34.5 });
        return "Both rows are in.";
      }),
    });
    await activate(bench);
    writesThenFails("b");
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    expect(rows()).toEqual(["a", "b"]);
    expect(await question(bench)).toMatchObject({ title: "Did sheet.append happen?", details: { tool: "sheet.append", args: { id: "b", euros: 34.5 } } });
    const done = await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } });
    expect([done.status, done.fallback?.by]).toEqual(["completed", "agent"]);
    expect(rows()).toEqual(["a", "b"]);
  });

  it("carries the key of its first try when the tool may be called again, and a new one once it has succeeded", async () => {
    const upserts = (source: string) => source.replaceAll("sheet.append", "sheet.upsert");
    bench = await open({
      database, config: { onFailure: { "*": "agent" } },
      trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.upsert", { id: "a", euros: 12 }], ["sheet.upsert", { id: "b", euros: 34.5 }]]),
      provider: agent(async (request) => {
        for (const [id, euros] of [["a", 12], ["b", 34.5], ["b", 34.5]] as const) await request.call("sheet.upsert", { id, euros });
        return "done";
      }),
    });
    await activate(bench, upserts(RETRY));
    // a fails once; b fails for the script twice, then goes through for the agent that takes over.
    const failing: Record<string, number> = { a: 1, b: 2 };
    const answerOf = bench.world.answer.bind(bench.world);
    bench.world.answer = (name) => {
      const id = name === "sheet.upsert" ? row(bench.world.sent.at(-1)!.args) : "";
      if (id && failing[id]!-- > 0) throw id === "a" ? new Error("socket hang up") : new ToolFailure("the sheet is locked");
      return answerOf(name);
    };
    const run = await runOnce(bench);
    expect([run.status, run.fallback?.by]).toEqual(["completed", "agent"]);
    const keys = (id: string) => bench.world.writes.filter((write) => row(write.args) === id).map((write) => write.key);
    const [a, b] = [keys("a"), keys("b")];
    expect([a.length, new Set(a).size]).toEqual([2, 1]);
    // Three tries of one write, then the agent makes it a second time on purpose.
    expect(b.length).toBe(4);
    expect(b.slice(0, 3)).toEqual([b[0], b[0], b[0]]);
    expect(b[3]).not.toBe(b[0]);
    expect(b[0]).not.toBe(a[0]);
  });

  it("waits for a person inside an agent step, and goes out once they say that it did not happen", async () => {
    bench = await open({
      database,
      provider: agent(async (request) => {
        await request.call("sheet.append", { id: "c", euros: 1 }).catch(() => request.call("sheet.append", { id: "c", euros: 1 }));
        return "checked";
      }),
    });
    await activate(bench, WITH_AGENT);
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && row(args) === "c" && tries++ === 0) throw new ToolFailure("the sheet is locked");
    };
    let tries = 0;
    const run = await runOnce(bench);
    expect([run.status, tries]).toEqual(["waiting", 1]);
    expect((await question(bench)).details).toMatchObject({ tool: "sheet.append", args: { id: "c", euros: 1 }, reason: expect.stringContaining("the sheet is locked") });
    expect((await answer(bench, run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["a", "b", "c"]);
  });

  it("waits for a person when the script makes what a failed agent step had made", async () => {
    bench = await open({
      database,
      provider: agent(async (request) => {
        await request.call("sheet.append", { id: "c", euros: 1 });
        throw new Error("the model stopped answering");
      }),
    });
    await activate(bench, SOURCE.replace("{ tools }", "{ tools, agent }").replace("return {", `if (items.length > 2) {
    try {
      await agent({ name: "rest", task: "Append the rest" });
    } catch {
      await tools.sheet.append({ id: "c", euros: 1 });
    }
  }
  return {`));
    bench.world.items.push({ id: "z", cents: 100 });
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    expect(rows()).toEqual(["a", "b", "z", "c"]);
    expect(((await question(bench)).details as { reason: string }).reason).toContain("by an agent whose step then failed");
    expect((await answer(bench, run, { approved: true, response: { alreadyDone: true } })).status).toBe("completed");
    expect(rows()).toEqual(["a", "b", "z", "c"]);
  });

  it("is answered from the journal when an agent step had made it and another agent takes over", async () => {
    const seen: string[] = [];
    bench = await open({
      database, config: { onFailure: { "*": "agent" } },
      provider: agent(async (request) => {
        seen.push(request.task);
        await request.call("sheet.append", { id: "c", euros: 1 });
        return "done";
      }),
    });
    await activate(bench, WITH_AGENT.replace("return {", 'if (items.length > 2) throw new Error("three items");\n  return {'));
    bench.world.items.push({ id: "z", cents: 100 });
    const run = await runOnce(bench);
    expect([run.status, run.fallback?.failure.code, seen.length]).toEqual(["completed", "SCRIPT_ERROR", 2]);
    expect(rows()).toEqual(["a", "b", "z", "c"]);
    expect(seen[1]).toContain('#4.0 tool sheet.append done input={"id":"c","euros":1}');
  });

  it("is not made again by a run that goes on after its user reconnected", async () => {
    bench = await open({ database });
    await activate(bench, SOURCE.replace("await tools.sheet.append({ id: item.id, euros: item.cents / 100 });", "{\n    try {\n      await tools.sheet.append({ id: item.id, euros: item.cents / 100 });\n    } catch {\n      continue;\n    }\n  }"));
    writesThenFails("a");
    let connected = false;
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && row(args) === "b" && !connected) throw new ToolFailure("reconnect the sheet", "auth");
    };
    const failed = await runOnce(bench);
    expect(failed.error?.code).toBe("TOOL_AUTH");
    connected = true;
    const runtime = await bench.project.runtime();
    await runtime.resume(failed.id);
    expect((await runtime.wait(failed.id)).status).toBe("completed");
    expect(rows()).toEqual(["a", "b"]);
  });

  it("is asked about when its tool lost an answer, and no longer counts as one that may be called again", async () => {
    bench = await open({ database, trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.upsert", { id: "a", euros: 12 }], ["sheet.upsert", { id: "b", euros: 34.5 }]]) });
    await activate(bench, RETRY.replaceAll("sheet.append", "sheet.upsert"));
    writesThenFails("a", 1, () => {
      bench.world.tools.find((tool) => tool.name === "sheet.upsert")!.idempotent = false;
      return new ToolFailure("the sheet is locked");
    });
    const run = await runOnce(bench);
    expect([run.status, (await question(bench)).kind, rows()]).toEqual(["waiting", "in_doubt", ["a"]]);
  });

  it("is not asked about again by the script once a person has answered for the agent", async () => {
    bench = await open({ database, provider: agent(async (request) => { await request.call("sheet.append", { id: "c", euros: 1 }); return "checked"; }) });
    await activate(bench, WITH_AGENT.replace("await agent(", `if (items.length > 2) await tools.sheet.append({ id: "c", euros: 1 }).catch(() => null);
  await agent(`).replace("return {", `if (items.length > 2) await tools.sheet.append({ id: "c", euros: 1 });
  return {`));
    bench.world.items.push({ id: "z", cents: 100 });
    writesThenFails("c");
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    expect((await answer(bench, run, { approved: true, response: { alreadyDone: true } })).status).toBe("completed");
    // Once before it failed, and once more at the end, where the script means it.
    expect(rows()).toEqual(["a", "b", "z", "c", "c"]);
  });

  it("is answered from the journal when it failed first and was made after that", async () => {
    bench = await open({
      database, config: { onFailure: { "*": "agent" } },
      provider: agent(async (request) => { await request.call("sheet.append", { id: "a", euros: 12 }); return "It is in."; }),
    });
    await activate(bench, RETRY.replace("return {", 'if (items.length > 2) throw new Error("three items");\n  return {'));
    bench.world.items.push({ id: "z", cents: 100 });
    let tries = 0;
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && row(args) === "a" && tries++ === 0) throw new ToolFailure("the month is closed", undefined, true);
    };
    const run = await runOnce(bench);
    expect([run.status, run.fallback?.by, rows()]).toEqual(["completed", "agent", ["a", "b", "z"]]);
  });

  // The agent may make what is left, or go through the whole list again. One yes is one write either way.
  describe.each([["what is left", 1], ["both again", 2]] as const)("when it was made once, then failed, and the agent that takes over makes %s", (_what, calls) => {
    const openWith = async (tool: "sheet.append" | "sheet.upsert", failure: ToolFailure) => {
      const told: Json[] = [];
      bench = await open({
        database, config: { onFailure: { "*": "agent" } },
        trace: (world) => traceOf(world, [["shop.list", {}], [tool, { id: "a", euros: 12 }], [tool, { id: "b", euros: 34.5 }]]),
        provider: agent(async (request) => {
          for (let i = 0; i < calls; i++) told.push(await request.call(tool, { id: "a", euros: 12 }));
          return "Both rows are in.";
        }),
      });
      await activate(bench, SOURCE.replace("sheet.append", tool));
      bench.world.items = [{ id: "a", cents: 1200 }, { id: "a", cents: 1200 }];
      let tries = 0;
      bench.world.before = (name) => {
        if (name === tool && ++tries === 2) throw failure;
      };
      return told;
    };

    it.each([
      ["it was made", new ToolFailure("the sheet is locked"), true], ["it was not made", new ToolFailure("the sheet is locked"), false],
      ["it was not made, as its source had said", new ToolFailure("the month is closed", undefined, true), false],
    ] as const)("a person says that %s", async (_answer, failure, made) => {
      const told = await openWith("sheet.append", failure);
      const run = await runOnce(bench);
      expect([run.status, rows(), told]).toEqual(["waiting", ["a"], []]);
      expect(((await question(bench)).details as { reason: string }).reason).toContain("made once earlier in this run, and failed the next time");
      const done = await answer(bench, run, { approved: true, ...(made ? { response: { alreadyDone: true, output: { ok: true } } } : {}) });
      expect([done.status, rows(), told]).toEqual(["completed", made ? ["a"] : ["a", "a"], Array(calls).fill({ ok: true })]);
    });

    it("nobody is asked for a tool that may be called again", async () => {
      const told = await openWith("sheet.upsert", new ToolFailure("the sheet is locked"));
      expect([(await runOnce(bench)).status, rows(), told]).toEqual(["completed", ["a", "a"], Array(calls).fill({ ok: true })]);
    });
  });

  it("is not answered for by another tenant's person", async () => {
    bench = await open({ database });
    const { store } = bench.project;
    const other = new Store(store.db, tenant());
    const args = { id: "c", euros: 1 };
    const asked = await other.createApproval({ kind: "in_doubt", workflow: "sync", version: 1, sig: "x", title: "Did it happen?", details: null });
    await other.decide(asked, { approved: true, by: "Eve" });
    const run = `run_${tenant()}`;
    await store.openStep({ runId: run, seq: 0, kind: "agent", name: "rest", sig: "x", effect: "write", status: "intent", input: null });
    await store.openAgentCall({ runId: run, seq: 0, n: 0, tool: "sheet.append", sig: signature("sheet.append", args), effect: "write", input: args });
    await store.settleAgentCall(run, 0, 0, { status: "error", error: { code: "TOOL_ERROR", message: "locked" } }, asked);
    expect(await store.attempts(run, "sheet.append", args)).toMatchObject([{ n: 0, answer: null }]);
  });
});
