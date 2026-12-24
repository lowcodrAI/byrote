import { afterEach, describe, expect, it } from "vitest";
import { ToolFailure, ZERO_USAGE, type AgentRequest, type AgentResult, type Json, type Run } from "./api.js";
import { activate, answer, DATABASES, open, runOnce, SOURCE, stubProvider, until, type Bench } from "./helpers.js";

type Plan = (request: AgentRequest, round: number) => Promise<string>;

/** A scripted agent: each round runs `plan` with the tools it was given, and reports what it did. */
function agent(plan: Plan) {
  const seen: AgentRequest[] = [];
  const provider = stubProvider([], async (request): Promise<AgentResult> => {
    seen.push(request);
    const text = await plan(request, seen.length);
    return { text, json: null, usage: { ...ZERO_USAGE, inputTokens: 3000, outputTokens: 400 }, costUsd: 0.021, durationMs: 1, model: "stub-agent", turns: 3 };
  });
  return { provider, seen };
}

/** Calls the tool and keeps what came back, or the refusal. */
const attempt = async (request: AgentRequest, name: string, args: Json) => request.call(name, args).then((output) => ({ output }), (error: Error) => ({ refused: error.message }));

const AGENT_SOURCE = SOURCE.replace("return {", 'await agent({ name: "rest", task: "Append the items again, as a check" });\n  return {').replace("{ tools }", "{ tools, agent }");

describe.each(DATABASES)("agent fallback, on %s", (database) => {
  let bench: Bench | null = null;
  afterEach(async () => {
    await bench?.project.close();
    bench = null;
  });

  it("finishes a run whose read drifted, says the agent did it and what it cost, and opens an investigation", async () => {
    const { provider, seen } = agent(async (request) => {
      const { output } = (await attempt(request, "shop.list", {})) as { output: { items: { id: string; amount: number }[] } };
      for (const item of output.items) await request.call("sheet.append", { id: item.id, euros: item.amount / 100 });
      return `Appended ${output.items.length} rows.`;
    });
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench);
    bench.world.items = [{ id: "a", amount: 1200 }, { id: "b", amount: 3450 }];

    const run = await runOnce(bench);
    expect(run.status).toBe("completed");
    expect(run.output).toBe("Appended 2 rows.");
    expect(run.fallback).toMatchObject({ by: "agent", failure: { code: "OUTPUT_DRIFT", step: "shop.list" }, inputTokens: 3000, outputTokens: 400, costUsd: 0.021 });
    expect(bench.world.writes.map((write) => write.args)).toEqual([{ id: "a", euros: 12 }, { id: "b", euros: 34.5 }]);
    // The agent had the version's tools, the journal and the failure.
    expect(seen[0]!.tools.map((tool) => tool.name)).toEqual(["shop.list", "sheet.append"]);
    expect(seen[0]!.task).toContain("OUTPUT_DRIFT");
    expect(seen[0]!.task).toContain("#0 tool shop.list error");
    const investigations = await bench.project.store.listInvestigations({ workflow: "sync" });
    expect(investigations.map((each) => [each.step, each.errorCode, each.count])).toEqual([["shop.list", "OUTPUT_DRIFT", 1]]);
  });

  it("never sends a write the script already made", async () => {
    const { provider } = agent(async (request) => {
      for (const [id, euros] of [["a", 12], ["b", 34.5]] as const) await request.call("sheet.append", { id, euros });
      return "Both rows are in.";
    });
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench);
    let broken = true;
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && (args as { id: string }).id === "b" && broken) {
        broken = false;
        // Its source says that nothing was done. A tool that does not say so has the agent wait: test/repeat.test.ts.
        throw new ToolFailure("the sheet is locked", undefined, true);
      }
    };

    const run = await runOnce(bench);
    expect(run.status).toBe("completed");
    expect(run.fallback?.failure.code).toBe("TOOL_ERROR");
    // a went out once, from the script; the agent was answered from the journal. b went out once, from the agent.
    expect(bench.world.writes.map((write) => (write.args as { id: string }).id)).toEqual(["a", "b"]);
    const calls = await bench.project.store.agentCalls(run.id, run.fallback!.seq);
    expect(calls.map((call) => [call.tool, (call.input as { id: string }).id, call.status])).toEqual([["sheet.append", "b", "done"]]);
  });

  it("takes over from a script that handled several things side by side, and goes on after a person's answer", async () => {
    const { provider, seen } = agent(async (request) => {
      await request.call("sheet.append", { id: "x", euros: 1 });
      return "Thing x is in, by hand.";
    });
    const stages: string[] = [];
    provider.complete = async ({ prompt }) => {
      const stage = /stage (\w+-\w)/.exec(prompt)![1]!;
      stages.push(stage);
      // y's second stage is answered while z's is still under way: the script has failed by then, and y would go on.
      if (stage === "two-z") await new Promise((resolve) => setTimeout(resolve, 500));
      return { text: "", json: { ok: true }, usage: ZERO_USAGE, costUsd: 0, durationMs: 1, model: "stub" };
    };
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    const ask = (stage: string) => `await llm({ name: "${stage}-" + id, task: "stage ${stage}-" + id, schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } as const });`;
    await activate(bench, SOURCE.replace("properties: {}", 'properties: { go: { type: "boolean" } }').replace("{ tools }", "{ tools, llm }").replace("  return {", `  if (input.go) await Promise.all(["x", "y", "z"].map(async (id) => {
    ${ask("one")}
    ${ask("two")}
    if (id === "x") throw new Error("thing x cannot be handled");
    ${ask("three")}
  }));
  return {`));
    let lost = true;
    bench.world.before = (tool, args) => {
      if (tool !== "sheet.append" || (args as { id: string }).id !== "x" || !lost) return;
      lost = false;
      throw new Error("socket hang up");
    };
    const run = await runOnce(bench, { go: true });
    expect(run).toMatchObject({ status: "waiting", error: null });
    expect([...stages].sort()).toEqual(["one-x", "one-y", "one-z", "two-x", "two-y", "two-z"]);
    expect(await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } })).toMatchObject({ status: "completed", fallback: { failure: { message: "thing x cannot be handled" } } });
    expect([seen.length, stages.length]).toEqual([2, 6]);
  });

  it("keeps a denied tool denied, and an ungranted one out of reach", async () => {
    const refusals: string[] = [];
    const { provider } = agent(async (request) => {
      for (const [name, args] of [["sheet.append", { id: "b", euros: 1 }], ["mail.send", { to: "x", text: "y" }], ["sheet.append", { id: "a", euros: 12 }]] as const) {
        const result = await attempt(request, name, args);
        if ("refused" in result) refusals.push(result.refused);
      }
      return "Done what I could.";
    });
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench);
    bench.project.config.policy.rules.unshift({ tool: "sheet.append", effect: "deny", args: { id: "b" } });
    bench.world.items = [{ id: "a", amount: 1200 }];

    const run = await runOnce(bench);
    expect(run.status).toBe("completed");
    expect(refusals).toEqual([expect.stringContaining("sheet.append is denied"), expect.stringContaining("not in this version's permissions")]);
    expect(bench.world.writes.map((write) => write.args)).toEqual([{ id: "a", euros: 12 }]);
    const calls = await bench.project.store.agentCalls(run.id, run.fallback!.seq);
    expect(calls.filter((call) => call.error?.code === "POLICY_DENIED").map((call) => call.tool)).toEqual(["sheet.append", "mail.send"]);
  });

  it("refuses a write that would need a person: the agent cannot wait for one, and nothing is sent", async () => {
    const refusals: string[] = [];
    const { provider } = agent(async (request) => {
      const result = await attempt(request, "sheet.append", { id: "a", euros: 12 });
      if ("refused" in result) refusals.push(result.refused);
      return "Could not append: it needs a person.";
    });
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench);
    bench.project.config.policy.rules.unshift({ tool: "sheet.append", effect: "ask" });
    bench.world.items = [{ id: "a", amount: 1200 }];

    const run = await runOnce(bench);
    expect(refusals).toEqual([expect.stringContaining("needs a person's approval, which an agent step cannot wait for")]);
    expect(bench.world.writes).toEqual([]);
    expect(run.status).not.toBe("waiting");
    const calls = await bench.project.store.agentCalls(run.id, run.fallback!.seq);
    expect(calls.filter((call) => call.error?.code === "POLICY_DENIED").map((call) => call.tool)).toEqual(["sheet.append"]);
  });

  it("never falls back after a lost connection: the run waits for the user to reconnect", async () => {
    const { provider, seen } = agent(async () => "should not run");
    bench = await open({ database, provider, config: { onFailure: { "*": "agent" } } });
    await activate(bench);
    bench.world.before = (tool) => {
      if (tool === "sheet.append") throw new ToolFailure("reconnect the sheet", "auth");
    };
    const run = await runOnce(bench);
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("TOOL_AUTH");
    expect(run.fallback).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it("fails as before when the workflow does not opt in", async () => {
    const { provider, seen } = agent(async () => "should not run");
    bench = await open({ database, provider, config: { onFailure: { "*": "agent", sync: "fail" } } });
    await activate(bench);
    bench.world.items = [{ id: "a", amount: 1200 }];
    const run = await runOnce(bench);
    expect([run.status, run.error?.code, seen.length]).toEqual(["failed", "OUTPUT_DRIFT", 0]);
  });
});

describe.each(DATABASES)("an agent's own tool calls, on %s", (database) => {
  let bench: Bench | null = null;
  afterEach(async () => {
    await bench?.project.close();
    bench = null;
  });

  const resumeAndWait = async (run: Run) => {
    const runtime = await bench!.project.runtime();
    await runtime.resume(run.id);
    return runtime.wait(run.id);
  };

  it("are journaled one by one, so an agent restarted after a lost connection does not redo a finished write", async () => {
    const { provider, seen } = agent(async (request) => {
      await request.call("sheet.append", { id: "c", euros: 1 });
      await request.call("sheet.append", { id: "d", euros: 2 });
      return "checked";
    });
    bench = await open({ database, provider });
    await activate(bench, AGENT_SOURCE);
    let connected = false;
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && (args as { id: string }).id === "d" && !connected) throw new ToolFailure("reconnect the sheet", "auth");
    };

    const failed = await runOnce(bench);
    expect([failed.status, failed.error?.code]).toEqual(["failed", "TOOL_AUTH"]);
    connected = true;
    const run = await resumeAndWait(failed);
    expect(run.status).toBe("completed");
    expect(seen).toHaveLength(2);
    // c went out once, though the restarted agent asked for it again.
    expect(bench.world.writes.map((write) => (write.args as { id: string }).id)).toEqual(["a", "b", "c", "d"]);
    const step = (await bench.project.store.listSteps(run.id)).find((each) => each.kind === "agent")!;
    expect((await bench.project.store.agentCalls(run.id, step.seq)).map((call) => [(call.input as { id: string }).id, call.status, call.error?.code ?? null]))
      .toEqual([["c", "done", null], ["d", "error", "TOOL_AUTH"], ["d", "done", null]]);
    const keys = bench.world.sent.filter((call) => call.tool === "sheet.append").map((call) => call.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("ask a person when a write was sent and never answered, then go on without sending it twice", async () => {
    const { provider } = agent(async (request) => {
      await request.call("sheet.append", { id: "c", euros: 1 });
      return "checked";
    });
    bench = await open({ database, provider });
    await activate(bench, AGENT_SOURCE);
    let timeouts = 1;
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && (args as { id: string }).id === "c" && timeouts-- > 0) throw new Error("socket hang up");
    };

    const waiting = await runOnce(bench);
    expect(waiting.status).toBe("waiting");
    const [approval] = await bench.project.store.listApprovals({ status: "pending" });
    expect(approval).toMatchObject({ kind: "in_doubt", title: "Did sheet.append happen?" });
    const runtime = await bench.project.runtime();
    await runtime.decide(approval!.id, { approved: true, by: "Ada", response: { alreadyDone: true, output: { ok: true } } });
    const run = await until(async () => { const now = await bench!.project.store.getRun(waiting.id); return now?.status === "completed" || now?.status === "failed" ? now : null; }, "the run after the answer");
    expect(run.status).toBe("completed");
    // Sent once, before the timeout; the person said it happened, and the agent was answered from the journal.
    expect(bench.world.writes.map((write) => (write.args as { id: string }).id)).toEqual(["a", "b"]);
  });
});
