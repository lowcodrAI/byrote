import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Byrote, ToolFailure } from "./api.js";
import { serveHttp } from "../src/mcp/serve.js";
import { activate, answer, DATABASES, open, question, rowOf as row, runOnce, stubAgent as agent, traceOf, until, WITH_AGENT, type Bench } from "./helpers.js";

const C = { id: "c", euros: 1 };
const D = { id: "d", euros: 2 };
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(DATABASES)("an agent's writes that overlap, on %s", (database) => {
  let bench: Bench;
  afterEach(() => bench.project.close());
  const rows = () => bench.world.writes.map((write) => row(write.args)).slice(2);

  it("are one write when its client gave up waiting and made it again", async () => {
    // The way an installed agent calls tools: through byrote's own endpoint, with a client that has a timeout.
    for (const again of ["while the first is under way", "after the first went through"]) {
      const said: string[] = [];
      bench = await open({
        database,
        provider: agent(async (request) => {
          const endpoint = await serveHttp(request.tools, request.call);
          const client = new Client({ name: "an-agent", version: "1.0.0" });
          await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } } }));
          const append = (timeout: number) => client.callTool({ name: "sheet__append", arguments: C }, { timeout }).then(() => said.push("answered"), () => said.push("gave up"));
          await append(200);
          if (again.startsWith("after")) await later(800);
          await append(5000);
          await client.close();
          await endpoint.close();
          return "checked";
        }),
      });
      await activate(bench, WITH_AGENT);
      bench.world.before = async (tool, args) => {
        if (tool === "sheet.append" && row(args) === "c") await later(600);
      };
      expect((await runOnce(bench)).status).toBe("completed");
      expect([again, said, rows()]).toEqual([again, ["gave up", "answered"], ["c"]]);
      await bench.project.close();
    }
    bench = await open({ database });
  });

  it("wait for a person when two alike were sent at once and the first was made, and are two if the person says so", async () => {
    for (const second of [true, false]) {
      bench = await open({ database, provider: agent(async (request) => { await Promise.all([request.call("sheet.append", C), request.call("sheet.append", C)]); return "checked"; }) });
      await activate(bench, WITH_AGENT);
      const run = await runOnce(bench);
      expect([run.status, rows()]).toEqual(["waiting", ["c"]]);
      expect(((await question(bench)).details as { reason: string }).reason).toContain("had not waited for the answer to the first one, which was made");
      expect((await answer(bench, run, { approved: true, ...(second ? {} : { response: { alreadyDone: true } }) })).status).toBe("completed");
      expect(rows()).toEqual(second ? ["c", "c"] : ["c"]);
      await bench.project.close();
    }
    bench = await open({ database });
  });

  it("are two, and nobody is asked, when the agent had the answer to the first one", async () => {
    bench = await open({ database, provider: agent(async (request) => { await request.call("sheet.append", C); await request.call("sheet.append", C); return "checked"; }) });
    await activate(bench, WITH_AGENT);
    expect([(await runOnce(bench)).status, rows()]).toEqual(["completed", ["c", "c"]]);
  });

  it("wait for a person once for each one more than the first", async () => {
    bench = await open({ database, provider: agent(async (request) => { await Promise.all([1, 2, 3].map(() => request.call("sheet.append", C))); return "checked"; }) });
    await activate(bench, WITH_AGENT);
    let run = await runOnce(bench);
    for (const sent of [["c"], ["c", "c"]]) {
      expect([run.status, rows()]).toEqual(["waiting", sent]);
      run = await answer(bench, run, { approved: true });
    }
    expect([run.status, rows()]).toEqual(["completed", ["c", "c", "c"]]);
  });

  it("are sent once for each yes, also when the step has to ask about another one after that", async () => {
    bench = await open({
      database,
      provider: agent(async (request) => {
        await Promise.all([request.call("sheet.append", C), request.call("sheet.append", C)]);
        await request.call("sheet.append", D);
        return "checked";
      }),
    });
    await activate(bench, WITH_AGENT);
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && row(args) === "d") throw new Error("socket hang up");
    };
    const run = await answer(bench, await runOnce(bench), { approved: true });
    expect([run.status, rows(), ((await question(bench)).details as { args: object }).args]).toEqual(["waiting", ["c", "c"], D]);
    expect([(await answer(bench, run, { approved: true, response: { alreadyDone: true } })).status, rows()]).toEqual(["completed", ["c", "c"]]);
  });

  it("wait for a person when two alike were sent at once and the first failed, unless its source says that nothing was done", async () => {
    for (const vouched of [false, true]) {
      bench = await open({ database, provider: agent(async (request) => { await Promise.allSettled([request.call("sheet.append", C), request.call("sheet.append", C)]); return "checked"; }) });
      await activate(bench, WITH_AGENT);
      let tries = 0;
      bench.world.before = async (tool, args) => {
        if (tool !== "sheet.append" || row(args) !== "c" || tries++ > 0) return;
        await later(100);
        throw new ToolFailure("the sheet is locked", undefined, vouched);
      };
      expect([(await runOnce(bench)).status, tries, rows()]).toEqual(vouched ? ["completed", 2, ["c"]] : ["waiting", 1, []]);
      await bench.project.close();
    }
    bench = await open({ database });
  });

  it("are all answered before the step ends, and before a person is asked", async () => {
    // The agent says that it is done while its write is still out, and that write then loses its answer.
    bench = await open({ database, provider: agent(async (request) => { void request.call("sheet.append", C).catch(() => null); return "checked"; }) });
    await activate(bench, WITH_AGENT);
    bench.world.before = async (tool, args) => {
      if (tool !== "sheet.append" || row(args) !== "c") return;
      await later(200);
      throw new Error("socket hang up");
    };
    expect((await runOnce(bench)).status).toBe("waiting");
    expect((await question(bench)).details).toMatchObject({ args: C });
    await bench.project.close();

    // The same when it waited for the first of two alike, and only the second is still out.
    bench = await open({ database, provider: agent(async (request) => {
      const first = request.call("sheet.append", C).catch(() => null);
      void request.call("sheet.append", C).catch(() => null);
      await first;
      return "checked";
    }) });
    await activate(bench, WITH_AGENT);
    let tries = 0;
    bench.world.before = async (tool, args) => {
      if (tool !== "sheet.append" || row(args) !== "c") return;
      if (tries++ === 0) throw new ToolFailure("the sheet is locked", undefined, true);
      await later(200);
      throw new Error("socket hang up");
    };
    expect([(await runOnce(bench)).status, tries]).toEqual(["waiting", 2]);
    await bench.project.close();

    // One loses its answer, the other is slow: by the time a person reads the question, the slow one is in.
    bench = await open({ database, provider: agent(async (request) => { await Promise.all([request.call("sheet.append", C), request.call("sheet.append", D)]); return "checked"; }) });
    await activate(bench, WITH_AGENT);
    let lost = true;
    let left = false;
    bench.world.before = async (tool, args) => {
      if (tool !== "sheet.append") return;
      if (row(args) === "d") {
        left = true;
        await later(400);
      }
      if (row(args) === "c" && lost) {
        lost = false;
        await until(async () => left, "the slow write to leave");
        throw new Error("socket hang up");
      }
    };
    const run = await runOnce(bench);
    expect([run.status, rows()]).toEqual(["waiting", ["d"]]);
    expect((await answer(bench, run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["d", "c"]);
  });

  it("are asked about one by one, and an answer is for the write in the question", async () => {
    bench = await open({ database, provider: agent(async (request) => { await Promise.all([request.call("sheet.append", C), request.call("sheet.append", D)]); return "checked"; }) });
    await activate(bench, WITH_AGENT);
    let down = true;
    let left = false;
    bench.world.before = async (tool, args) => {
      if (tool !== "sheet.append" || !down || !["c", "d"].includes(row(args))) return;
      if (row(args) === "c") {
        left = true;
        await later(300);
      } else await until(async () => left, "the first write to leave");
      throw new Error("socket hang up");
    };
    const run = await runOnce(bench);
    down = false;
    // d lost its answer first, though c was sent first.
    expect((await question(bench)).details).toMatchObject({ args: D });
    expect((await answer(bench, run, { approved: true, response: { alreadyDone: true } })).status).toBe("waiting");
    expect((await question(bench)).details).toMatchObject({ args: C });
    expect((await answer(bench, run, { approved: true })).status).toBe("completed");
    expect(rows()).toEqual(["c"]);
  });

  it("are not sent once the step has stopped for another one", async () => {
    bench = await open({ database, provider: agent(async (request) => { await Promise.allSettled([request.call("sheet.append", C), request.call("sheet.append", D)]); return "checked"; }) });
    await activate(bench, WITH_AGENT);
    bench.world.before = (tool, args) => {
      if (tool === "sheet.append" && row(args) === "c") throw new Error("socket hang up");
    };
    // The journal is slow to say whether d was tried before; by then c has no answer, and a person has to be asked.
    const store = bench.project.store;
    const attempts = store.attempts.bind(store);
    store.attempts = async (run, tool, args) => {
      if (row(args) === "d") await later(300);
      return attempts(run, tool, args);
    };
    const run = await runOnce(bench);
    expect([run.status, rows()]).toEqual(["waiting", []]);
    expect((await store.agentCalls(run.id, 3)).map((call) => row(call.input))).toEqual(["c"]);
  });

  it("keep the first try's key when the tool may be called again, also after their step has failed", async () => {
    bench = await open({
      database,
      trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.append", { id: "a", euros: 12 }], ["sheet.append", { id: "b", euros: 34.5 }], ["sheet.upsert", { id: "z", euros: 0 }]]),
      provider: agent(async (request) => {
        await request.call("sheet.upsert", C).catch(() => request.call("sheet.upsert", C));
        throw new Error("the model stopped answering");
      }),
    });
    await activate(bench, WITH_AGENT.replace('await agent({ name: "rest", task: "Append the rest" });', `await tools.sheet.upsert({ id: "z", euros: 0 });
  if (items.length > 2) await agent({ name: "rest", task: "Append the rest" }).catch(() => tools.sheet.upsert({ id: "c", euros: 1 }));`));
    bench.world.items.push({ id: "y", cents: 100 });
    const answerOf = bench.world.answer.bind(bench.world);
    let tries = 0;
    bench.world.answer = (name) => {
      if (name === "sheet.upsert" && row(bench.world.sent.at(-1)!.args) === "c" && tries++ === 0) throw new ToolFailure("the sheet is locked");
      return answerOf(name);
    };
    expect((await runOnce(bench)).status).toBe("completed");
    const keys = bench.world.writes.filter((write) => row(write.args) === "c").map((write) => write.key);
    expect([keys.length, new Set(keys).size]).toEqual([3, 1]);
  });
});

// One process holds one durable engine per tenant on Postgres, so the second one below needs SQLite.
it("a write that was cut off is sent again with the key it left with", async () => {
  const first = await open({
    trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.append", { id: "a", euros: 12 }], ["sheet.append", { id: "b", euros: 34.5 }], ["sheet.upsert", { id: "z", euros: 0 }]]),
    provider: agent(async (request) => { await request.call("sheet.upsert", C); return "checked"; }),
  });
  await activate(first, WITH_AGENT.replace("await agent(", 'await tools.sheet.upsert({ id: "z", euros: 0 });\n  await agent('));
  const { store, config } = first.project;
  for (const cut of ["z", "c"]) {
    const before = first.world.sent.length;
    let hang = true;
    first.world.before = async (tool, args) => {
      if (tool !== "sheet.upsert" || row(args) !== cut || !hang) return;
      hang = false;
      first.world.sent.push({ tool, args });
      await new Promise(() => undefined);
    };
    const run = await (await first.project.runtime()).start("sync", {});
    await until(async () => first.world.sent.slice(before).some((call) => call.tool === "sheet.upsert" && row(call.args) === cut), "the write to leave");
    // What the journal says it left with. A key worked out again could only be right by luck.
    await store.db.exec(`UPDATE ${cut === "z" ? "br_steps" : "br_agent_calls"} SET sent_key = 'left-with-this' WHERE tenant_id = $1 AND run_id = $2 AND status = 'intent' AND sent_key IS NOT NULL`, [store.tenant, run.id]);
    const second = await Byrote.open({
      root: config.root, transport: first.world.transport, provider: agent(async (request) => { await request.call("sheet.upsert", C); return "checked"; }),
      config: { tenant: config.tenant, database: config.database, policy: config.policy },
    });
    const runtime = await second.runtime();
    await runtime.recover(run.id);
    expect((await runtime.wait(run.id)).status).toBe("completed");
    expect(first.world.sent.slice(before).filter((call) => call.tool === "sheet.upsert" && row(call.args) === cut).map((call) => call.key)).toEqual([undefined, "left-with-this"]);
    await second.close();
  }
  await store.close();
});
