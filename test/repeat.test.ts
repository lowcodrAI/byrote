import { afterEach, describe, expect, it } from "vitest";
import { ByroteError, ToolFailure, ZERO_USAGE, type AgentRequest, type AgentResult, type Json, type Run } from "./api.js";
import { activate, DATABASES, open, runOnce, SOURCE, stubProvider, traceOf, until, type Bench } from "./helpers.js";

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
const WITH_AGENT = SOURCE.replace("{ tools }", "{ tools, agent }").replace("return {", 'await agent({ name: "rest", task: "Append the rest" });\n  return {');
const row = (args: Json): string => (args as { id: string }).id;

function agent(plan: (request: AgentRequest, round: number) => Promise<string>) {
  let rounds = 0;
  return stubProvider([], async (request): Promise<AgentResult> => {
    const text = await plan(request, ++rounds);
    return { text, json: null, usage: ZERO_USAGE, costUsd: 0, durationMs: 1, model: "stub-agent", turns: 1 };
  });
}

describe.each(DATABASES)("a write that failed and comes again in the same run, on %s", (database) => {
  let bench: Bench;
  afterEach(() => bench.project.close());

  /** The tool makes its write, then fails `times` times for this row. */
  const writesThenFails = (id: string, times = 1, failure: () => Error = () => new ToolFailure("the connection to the sheet was reset")) => {
    const answer = bench.world.answer.bind(bench.world);
    bench.world.answer = (name) => {
      if (name.startsWith("sheet.") && row(bench.world.sent.at(-1)!.args) === id && times-- > 0) throw failure();
      return answer(name);
    };
  };
  const rows = () => bench.world.writes.map((write) => row(write.args));
  const question = async () => {
    const pending = await bench.project.store.listApprovals({ status: "pending" });
    expect(pending).toHaveLength(1);
    return pending[0]!;
  };
  const settled = (run: Run) => until(async () => {
    const now = (await bench.project.store.getRun(run.id))!;
    return now.status === "completed" || now.status === "failed" || (now.status === "waiting" && (await bench.project.store.isAsking(run.id))) ? now : null;
  }, "the run to go on");
  const answer = async (run: Run, decision: { approved: boolean; response?: Json }) => {
    await (await bench.project.runtime()).decide((await question()).id, { by: "Ada", ...decision });
    return settled(run);
  };

  it("waits for a person, who can say that it was made", async () => {
    bench = await open({ database });
    await activate(bench, RETRY);
    writesThenFails("a");
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    expect(rows()).toEqual(["a"]);
    const asked = await question();
    expect(asked).toMatchObject({ kind: "in_doubt", title: "Did sheet.append happen?", details: { args: { id: "a", euros: 12 } } });
    expect((asked.details as { reason: string }).reason).toContain("the connection to the sheet was reset");

    expect((await answer(run, { approved: true, response: { alreadyDone: true, output: { ok: true } } })).status).toBe("completed");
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
    expect((await answer(run, { approved: true })).status).toBe("waiting");
    expect(rows()).toEqual(["a", "a"]);
    expect((await answer(run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["a", "a", "a", "b", "a"]);
  });

  it("is not made by an agent either when the person says no", async () => {
    let rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": "agent" } }, provider: agent(async () => { rounds++; return "should not run"; }) });
    await activate(bench, RETRY);
    writesThenFails("a");
    const run = await answer(await runOnce(bench), { approved: false });
    expect([run.status, run.error?.code, run.fallback, rounds]).toEqual(["failed", "APPROVAL_REJECTED", null, 0]);
    expect(rows()).toEqual(["a"]);
  });

  it("is asked about each time it comes again after a no", async () => {
    bench = await open({ database });
    await activate(bench, RETRY);
    // No answer came back the first time, so the no is all there is to go by.
    writesThenFails("a", 1, () => new Error("socket hang up"));
    const run = await runOnce(bench);
    expect((await answer(run, { approved: false })).status).toBe("waiting");
    expect((await question()).details).toMatchObject({ reason: expect.stringContaining("rejected by Ada") });
    expect((await answer(run, { approved: false })).error?.code).toBe("APPROVAL_REJECTED");
    expect(rows()).toEqual(["a"]);
  });

  it("is one question, about the write and its doubt, when the policy asks before each write", async () => {
    bench = await open({ database, config: { policy: { rules: [{ tool: "sheet.append", effect: "ask" }] } } });
    await activate(bench, RETRY);
    writesThenFails("a");
    bench.world.items.pop();
    let run = await runOnce(bench);
    // A no to the first try: it never left, so the second is the policy's question again.
    await answer(run, { approved: false });
    expect([(await question()).kind, rows()]).toEqual(["tool", []]);
    await answer(run, { approved: false });

    run = await runOnce(bench);
    expect([(await question()).kind, rows()]).toEqual(["tool", []]);
    expect((await answer(run, { approved: true })).status).toBe("waiting");
    // The yes was to the first try. It says nothing about what became of it.
    expect([(await question()).kind, rows()]).toEqual(["in_doubt", ["a"]]);
    expect((await answer(run, { approved: true })).status).toBe("completed");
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
    expect(await question()).toMatchObject({ title: "Did sheet.append happen?", details: { tool: "sheet.append", args: { id: "b", euros: 34.5 } } });
    const done = await answer(run, { approved: true, response: { alreadyDone: true, output: { ok: true } } });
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
    const answer = bench.world.answer.bind(bench.world);
    bench.world.answer = (name) => {
      const id = name === "sheet.upsert" ? row(bench.world.sent.at(-1)!.args) : "";
      if (id && failing[id]!-- > 0) throw id === "a" ? new Error("socket hang up") : new ToolFailure("the sheet is locked");
      return answer(name);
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
    expect((await question()).details).toMatchObject({ tool: "sheet.append", args: { id: "c", euros: 1 }, reason: expect.stringContaining("the sheet is locked") });
    expect((await answer(run, { approved: true })).status).toBe("completed");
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
    expect(((await question()).details as { reason: string }).reason).toContain("by an agent whose step then failed");
    expect((await answer(run, { approved: true, response: { alreadyDone: true } })).status).toBe("completed");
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

  it("takes an answer for the write in the question only, and asks about the other one next", async () => {
    let hang = true;
    bench = await open({
      database,
      provider: agent(async (request) => {
        await Promise.all([request.call("sheet.append", { id: "c", euros: 1 }), request.call("sheet.append", { id: "d", euros: 2 })]);
        return "checked";
      }),
    });
    await activate(bench, WITH_AGENT);
    bench.world.before = async (tool, args) => {
      if (tool !== "sheet.append" || !hang) return;
      if (row(args) === "d") await new Promise(() => undefined);
      if (row(args) === "c") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        throw new Error("socket hang up");
      }
    };
    const run = await runOnce(bench);
    expect((await question()).details).toMatchObject({ args: { id: "c" } });
    hang = false;
    expect((await answer(run, { approved: true, response: { alreadyDone: true } })).status).toBe("waiting");
    expect((await question()).details).toMatchObject({ args: { id: "d" } });
    expect((await answer(run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["a", "b", "d"]);
  });

  it("is asked about when an agent sent two alike at once, one failed and the other went through", async () => {
    const same = { id: "c", euros: 1 };
    bench = await open({
      database,
      provider: agent(async (request) => {
        const both = await Promise.allSettled([request.call("sheet.append", same), request.call("sheet.append", same)]);
        if (both.some((one) => one.status === "rejected")) await request.call("sheet.append", same);
        return "checked";
      }),
    });
    await activate(bench, WITH_AGENT);
    let tries = 0;
    bench.world.before = async (tool, args) => {
      if (tool !== "sheet.append" || row(args) !== "c" || tries++ > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
      throw new ToolFailure("the sheet is locked");
    };
    const run = await runOnce(bench);
    expect([run.status, tries]).toEqual(["waiting", 2]);
    expect(rows()).toEqual(["a", "b", "c"]);
  });

  it("keeps the key of a try that was cut off, whatever failed after it", async () => {
    const same = { id: "c", euros: 1 };
    let connected = false;
    let sent = () => undefined as void;
    const underway = new Promise<void>((resolve) => (sent = resolve));
    bench = await open({
      database,
      trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.append", { id: "a", euros: 12 }], ["sheet.append", { id: "b", euros: 34.5 }], ["sheet.upsert", { id: "z", euros: 0 }]]),
      provider: agent(async (request) => {
        const first = request.call("sheet.upsert", same).catch(() => null);
        await underway;
        await request.call("sheet.upsert", same).catch(() => null);
        await request.call("sheet.append", { id: "d", euros: 2 });
        await first;
        return "checked";
      }),
    });
    await activate(bench, WITH_AGENT.replace("await agent(", 'await tools.sheet.upsert({ id: "z", euros: 0 });\n  await agent('));
    bench.world.before = (_tool, args) => {
      if (row(args) === "d" && !connected) throw new ToolFailure("reconnect the sheet", "auth");
    };
    const answerOf = bench.world.answer.bind(bench.world);
    let tries = 0;
    bench.world.answer = (name) => {
      if (name !== "sheet.upsert" || row(bench.world.sent.at(-1)!.args) !== "c" || tries++ > 1) return answerOf(name);
      if (tries === 2) throw new ToolFailure("the sheet is locked");
      sent();
      return new Promise(() => undefined) as unknown as Json;
    };
    const failed = await runOnce(bench);
    expect(failed.error?.code).toBe("TOOL_AUTH");
    connected = true;
    const runtime = await bench.project.runtime();
    await runtime.resume(failed.id);
    expect((await runtime.wait(failed.id)).status).toBe("completed");
    const keys = bench.world.writes.filter((write) => row(write.args) === "c").map((write) => write.key);
    expect(keys[2]).toBe(keys[0]);
  });

  it("is not sent once its agent step has stopped for another write", async () => {
    bench = await open({
      database,
      provider: agent(async (request) => {
        await Promise.allSettled([request.call("sheet.append", { id: "c", euros: 1 }), request.call("sheet.append", { id: "d", euros: 2 })]);
        return "checked";
      }),
    });
    await activate(bench, WITH_AGENT);
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && row(args) === "c") throw new Error("socket hang up");
    };
    // The journal is slow to say whether d was tried before; by then c has no answer, and a person has to be asked.
    const store = bench.project.store;
    const attempts = store.attempts.bind(store);
    let looked = false;
    store.attempts = async (run, tool, args) => {
      if (row(args) === "d") {
        await new Promise((resolve) => setTimeout(resolve, 300));
        looked = true;
      }
      return attempts(run, tool, args);
    };
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    await until(async () => looked, "the look at the journal");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rows()).toEqual(["a", "b"]);
    expect((await store.agentCalls(run.id, 3)).map((call) => row(call.input))).toEqual(["c"]);
  });
});
