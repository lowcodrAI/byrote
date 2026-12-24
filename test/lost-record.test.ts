import { afterEach, describe, expect, it } from "vitest";
import { ToolFailure } from "./api.js";
import { activate, answer, DATABASES, open, question, rowOf as row, runOnce, SOURCE, stubAgent as agent, stubProvider, traceOf, until, WITH_AGENT, type Bench } from "./helpers.js";

/** A write went out, and the statement that records what became of it fails: a restart of the database, a failover. */
describe.each(DATABASES)("a result byrote could not record, on %s", (database) => {
  let bench: Bench;
  let rounds: number;
  afterEach(() => bench.project.close());

  const rows = () => bench.world.writes.map((write) => row(write.args));
  const questions = async () => (await bench.project.store.listApprovals({ status: "pending" })).length;
  const both = (tool: string) => agent(async (request) => {
    rounds++;
    await request.call(tool, { id: "a", euros: 12 });
    await request.call(tool, { id: "b", euros: 34.5 });
    return "Both rows are in.";
  });
  /** The first `times` calls of this store method that match fail, as they do when the connection is lost. */
  const breaks = (method: "moveStep" | "settleAgentCall" | "settleRun", match: (...args: any[]) => boolean, times = 1) => {
    const store = bench.project.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = store[method]!.bind(store);
    store[method] = async (...args) => {
      if (match(...args) && times-- > 0) throw new Error("Connection terminated unexpectedly");
      return real(...args);
    };
  };
  const secondWriteDone = (_run: string, seq: number, _from: string, to: { status: string }) => seq === 2 && to.status === "done";

  it.each(["agent", "fail"] as const)("is asked about, and the script goes on after the answer: onFailure %s", async (onFailure) => {
    rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": onFailure } }, provider: both("sheet.append") });
    await activate(bench);
    breaks("moveStep", secondWriteDone);
    const run = await runOnce(bench);
    expect(rows()).toEqual(["a", "b"]);
    expect(run.status).toBe("waiting");
    expect(await question(bench)).toMatchObject({ kind: "in_doubt", title: "Did sheet.append happen?", details: { args: { id: "b", euros: 34.5 } } });

    const ended = await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } });
    expect(ended).toMatchObject({ status: "completed", output: { rows: 2 }, fallback: null });
    expect(rows()).toEqual(["a", "b"]);
    expect(rounds).toBe(0);
  });

  it("is sent again with the key it left with, when the tool may be called again", async () => {
    rounds = 0;
    bench = await open({
      database, config: { onFailure: { "*": "agent" } }, provider: both("sheet.upsert"),
      trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.upsert", { id: "a", euros: 12 }], ["sheet.upsert", { id: "b", euros: 34.5 }]]),
    });
    await activate(bench, SOURCE.replaceAll("sheet.append", "sheet.upsert"));
    breaks("moveStep", secondWriteDone);
    const run = await runOnce(bench);
    expect(run).toMatchObject({ status: "completed", fallback: null });
    expect(rows()).toEqual(["a", "b", "b"]);
    expect(bench.world.writes[2]!.key).toBe(bench.world.writes[1]!.key);
    expect(rounds).toBe(0);
  });

  it("does not hand a run whose script has ended to an agent", async () => {
    rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": "agent" } }, provider: both("sheet.append") });
    await activate(bench);
    breaks("settleRun", (_run, _owner, result: { status: string }) => result.status === "completed");
    expect(await runOnce(bench)).toMatchObject({ status: "completed", output: { rows: 2 }, fallback: null });
    expect(rows()).toEqual(["a", "b"]);
    expect(rounds).toBe(0);
  });

  it("ends the run when it cannot be recorded time after time, and no agent takes over", async () => {
    rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": "agent" } }, provider: both("sheet.append") });
    await activate(bench);
    breaks("moveStep", (_run, seq: number) => seq === 0, 1000);
    const run = await runOnce(bench);
    expect(run).toMatchObject({ status: "failed", error: { message: "Connection terminated unexpectedly", step: "shop.list" } });
    expect(rows()).toEqual([]);
    expect(rounds).toBe(0);
  });

  it("stops an agent before it makes the write again", async () => {
    const tries: string[] = [];
    bench = await open({
      database,
      provider: agent(async (request) => {
        const send = () => request.call("sheet.append", { id: "c", euros: 1 }).then(() => "done", (error: Error) => error.message);
        tries.push(await send());
        if (tries.length === 1) tries.push(await send());
        return "The row is in.";
      }),
    });
    await activate(bench, WITH_AGENT);
    const answerOf = bench.world.answer.bind(bench.world);
    let failures = 1;
    bench.world.answer = (name) => {
      if (name === "sheet.append" && row(bench.world.sent.at(-1)!.args) === "c" && failures-- > 0) throw new ToolFailure("the connection to the sheet was reset");
      return answerOf(name);
    };
    breaks("settleAgentCall", (_run, _seq, _n, to: { status: string }) => to.status === "error");
    const run = await runOnce(bench);
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(run.status).toBe("waiting");
    expect(await question(bench)).toMatchObject({ kind: "in_doubt", details: { tool: "sheet.append", args: { id: "c", euros: 1 } } });
    expect((await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } })).status).toBe("completed");
    expect(rows()).toEqual(["a", "b", "c"]);
  });

  it.each(["is waited for", "is asked about, if its answer cannot be saved,"])("%s when the sandbox stops while a write is under way", async (what) => {
    const unsaved = what !== "is waited for";
    rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": "agent" } }, provider: both("sheet.append") });
    // The last write is not awaited. With a third item the script then names a step in a way no message may, and is stopped.
    await activate(bench, WITH_AGENT.replace(
      "for (const item of items) await tools.sheet.append({ id: item.id, euros: item.cents / 100 });",
      `const row = (item: { id: string; cents: number }) => tools.sheet.append({ id: item.id, euros: item.cents / 100 });
  for (const item of items.slice(0, -1)) await row(item);
  const last = row(items.at(-1)!);
  if (items.length > 2) await agent({ name: "x".repeat(1001), task: "never" });
  await last;`,
    ));
    bench.world.items = [{ id: "c", cents: 100 }, { id: "a", cents: 1200 }, { id: "b", cents: 3450 }];
    bench.world.before = (tool, args) => (tool === "sheet.append" && row(args) === "b" ? new Promise((resolve) => setTimeout(resolve, 400)) : undefined);
    if (unsaved) breaks("moveStep", (_run, seq: number, _from, to: { status: string }) => seq === 3 && to.status === "done");
    const run = await runOnce(bench);
    if (unsaved) {
      expect([run.status, rounds, rows()]).toEqual(["waiting", 0, ["c", "a", "b"]]);
      expect(await question(bench)).toMatchObject({ kind: "in_doubt", details: { args: { id: "b", euros: 34.5 } } });
      return;
    }
    expect(run.fallback).toMatchObject({ by: "agent", failure: { message: "the sandbox sent a malformed message" } });
    expect(rounds).toBe(1);
    expect(rows()).toEqual(["c", "a", "b"]);
  });

  /** Row a is refused, so the script has failed while row b is still under way. */
  const together = async (onFailure: "agent" | "fail") => {
    rounds = 0;
    bench = await open({
      database, config: { onFailure: { "*": onFailure } },
      provider: agent(async (request) => {
        rounds++;
        await request.call("sheet.append", { id: "b", euros: 34.5 });
        return "Row b is in.";
      }),
    });
    await activate(bench, SOURCE.replace(
      "for (const item of items) await tools.sheet.append({ id: item.id, euros: item.cents / 100 });",
      "await Promise.all(items.map((item) => tools.sheet.append({ id: item.id, euros: item.cents / 100 })));",
    ));
    const answerOf = bench.world.answer.bind(bench.world);
    bench.world.answer = (name) => {
      if (name === "sheet.append" && row(bench.world.sent.at(-1)!.args) === "a") throw new ToolFailure("the sheet refused the row");
      return answerOf(name);
    };
  };
  it.each([["gets no answer", "agent"], ["gets no answer", "fail"], ["is made and not recorded", "agent"], ["is made and its record is dropped", "agent"]] as const)(
    "is asked about when the script had already failed and the write %s: onFailure %s", async (what, onFailure) => {
      await together(onFailure);
      let tries = 0;
      bench.world.before = async (tool, args) => {
        if (tool !== "sheet.append" || row(args) !== "b" || ++tries > 1) return;
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (what === "gets no answer") throw new Error("socket hang up");
      };
      if (what === "is made and not recorded") breaks("moveStep", secondWriteDone);
      if (what === "is made and its record is dropped") {
        // Nothing reports the loss: only the journal shows it.
        const { store } = bench.project;
        const real = store.moveStep.bind(store);
        let drops = 1;
        store.moveStep = async (runId, seq, from, to, sql) => (secondWriteDone(runId, seq, from, to) && drops-- > 0 ? undefined : real(runId, seq, from, to, sql));
      }
      const run = await runOnce(bench);
      expect([run.status, tries, rounds, await questions()]).toEqual(["waiting", 1, 0, 1]);
      expect(await question(bench)).toMatchObject({ kind: "in_doubt", details: { args: { id: "b", euros: 34.5 } } });
      const ended = await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } });
      // Row a was refused, so the script still fails. An agent that follows gets row b's answer from the journal.
      expect([ended.status, tries, rounds]).toEqual(onFailure === "agent" ? ["completed", 1, 1] : ["failed", 1, 0]);
    });

  it("leaves a model's answer that comes meanwhile in the journal, and asks for it once", async () => {
    let slow = 0;
    const provider = stubProvider([(prompt) => ({ tone: prompt.includes("second") ? "dry" : "warm" })]);
    const complete = provider.complete.bind(provider);
    provider.complete = async (request) => {
      if (request.prompt.includes("second")) {
        slow++;
        await new Promise((resolve) => setTimeout(resolve, 900));
      }
      return complete(request);
    };
    bench = await open({ database, provider });
    const pick = (name: string) => `llm({ name: "${name}", task: "The ${name} tone", schema: { type: "object", properties: { tone: { type: "string" } }, required: ["tone"], additionalProperties: false } as const })`;
    await activate(bench, SOURCE.replace("{ tools }", "{ tools, llm }").replace("return {", `const [a, b] = await Promise.all([${pick("first")}, ${pick("second")}]);\n  return { tones: a.tone + b.tone,`));
    slow = 0;
    breaks("moveStep", (_run, seq: number, _from, to: { status: string }) => seq === 3 && to.status === "done");
    expect(await runOnce(bench)).toMatchObject({ status: "completed", output: { rows: 2, tones: "warmdry" } });
    expect(slow).toBe(1);
  });

  it("is left to the process that took the run over meanwhile", async () => {
    rounds = 0;
    bench = await open({ database, config: { onFailure: { "*": "agent" } }, provider: both("sheet.append") });
    await activate(bench);
    const { store } = bench.project;
    const real = store.moveStep.bind(store);
    let taken: string | null = null;
    store.moveStep = async (runId, seq, from, to, sql) => {
      if (taken || seq !== 2 || to.status !== "done") return real(runId, seq, from, to, sql);
      taken = runId;
      await store.db.exec("UPDATE br_runs SET lease_owner = 'another', lease_until = $3 WHERE tenant_id = $1 AND id = $2", [bench.project.config.tenant, runId, Date.now() + 60_000]);
      throw new Error("Connection terminated unexpectedly");
    };
    await (await bench.project.runtime()).start(bench.trace.name, {});
    await until(async () => taken, "the second write");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect([rows(), rounds, await questions(), (await store.getRun(taken!))!.status]).toEqual([["a", "b"], 0, 0, "running"]);
    expect((await store.listSteps(taken!)).map((step) => step.status)).toEqual(["done", "done", "intent"]);
  });

  it("is asked about when it is the fallback agent's, for a script that failed before its first call", async () => {
    bench = await open({
      database, config: { onFailure: { "*": "agent" } },
      provider: agent(async (request) => {
        await request.call("sheet.append", { id: "c", euros: 1 }).catch(() => undefined);
        return "The row is in.";
      }),
    });
    await activate(bench, SOURCE.replace("properties: {}", 'properties: { empty: { type: "boolean" } }').replace("  const { items }", '  if (input.empty) throw new Error("nothing to do");\n  const { items }'));
    let failures = 1;
    const answerOf = bench.world.answer.bind(bench.world);
    bench.world.answer = (name) => {
      if (name === "sheet.append" && failures-- > 0) throw new ToolFailure("the connection to the sheet was reset");
      return answerOf(name);
    };
    breaks("settleAgentCall", (_run, _seq, _n, to: { status: string }) => to.status === "error");
    const run = await runOnce(bench, { empty: true });
    expect(run).toMatchObject({ status: "waiting", error: null });
    expect(await question(bench)).toMatchObject({ kind: "in_doubt", details: { args: { id: "c", euros: 1 } } });
    expect(await answer(bench, run, { approved: true, response: { alreadyDone: true, output: { ok: true } } })).toMatchObject({ status: "completed", fallback: { by: "agent" } });
    expect(rows()).toEqual(["c"]);
  });
});
