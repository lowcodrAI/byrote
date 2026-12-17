import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { agentAccess, toolbox } from "../src/mcp/toolbox.js";
import type { Json } from "../src/types.js";
import { activate, addVersion, DATABASES, open, SOURCE, stubProvider, until, type Bench } from "./helpers.js";

const bin = join(import.meta.dirname, "../bin/byrote.js");
type Answer = Record<string, Json>;
const connect = (bench: Bench, allowWrites = false) => {
  const box = toolbox(agentAccess(bench.project, { allowWrites }));
  return { names: async () => (await box.list()).map((tool) => tool.name), list: box.list, call: async (name: string, args: Json = {}) => (await box.call(name, args)) as Answer };
};
const FIXED = ["byrote_run_status", "byrote_record_start", "byrote_record_call", "byrote_record_stop", "byrote_compile", "byrote_verify"];

describe.each(DATABASES)("workflows as tools on %s", (database) => {
  it("shows a workflow only after a person exposed it, and runs it in one call", async () => {
    const bench = await open({ database });
    await activate(bench);
    const agent = connect(bench);
    expect(await agent.names()).toEqual(FIXED);
    await expect(agent.call("sync")).rejects.toThrow(/unknown tool/);
    await bench.project.store.setExposed("sync", true);
    expect(await agent.names()).toEqual(["sync", ...FIXED]);
    const answer = await agent.call("sync");
    expect(answer).toMatchObject({ status: "completed", output: { rows: 2 }, workflow: "sync", version: 1 });
    expect(bench.world.writes).toHaveLength(2);
    expect((await bench.project.store.getRun(String(answer.run_id)))?.trigger).toBe("mcp");
    await bench.project.store.setExposed("sync", false);
    expect(await agent.names()).toEqual(FIXED);
    await expect(agent.call("byrote_run_status", { run_id: answer.run_id! })).rejects.toThrow(/no run/);
    await bench.project.close();
  });

  it("the same idempotency key never writes twice, even when two calls race", async () => {
    const bench = await open({ database });
    await activate(bench);
    await bench.project.store.setExposed("sync", true);
    const agent = connect(bench);
    const answers = await Promise.all([1, 2, 3].map(() => agent.call("sync", { idempotency_key: "monday" })));
    expect(new Set(answers.map((answer) => answer.run_id)).size).toBe(1);
    expect(bench.world.writes).toHaveLength(2);
    await agent.call("sync");
    expect(bench.world.writes).toHaveLength(4);
    await bench.project.close();
  });

  it('a held write answers at once with "waiting for approval", and the run finishes after a person says yes', async () => {
    const bench = await open({ database, config: { policy: { rules: [{ tool: "sheet.append", effect: "ask" }] } } });
    const version = await addVersion(bench);
    const { approvalId } = await bench.project.verify(version.workflow, { version: 1 });
    await bench.project.decide(approvalId!, { approved: true, by: "Ada" });
    await bench.project.store.setExposed("sync", true);
    const agent = connect(bench);
    const answer = await agent.call("sync");
    expect(answer.status).toBe("waiting for approval");
    const [held] = answer.waiting_for as { a_person_runs: string }[];
    expect(held!.a_person_runs).toMatch(/^byrote approve apr_/);
    expect(bench.world.writes).toHaveLength(0);
    const runtime = await bench.project.runtime();
    const finished = await until(async () => {
      for (const item of await bench.project.store.listApprovals({ status: "pending" })) await runtime.decide(item.id, { approved: true, by: "Ada" });
      const now = await agent.call("byrote_run_status", { run_id: answer.run_id! });
      return now.status === "completed" && now;
    }, "the held run");
    expect(finished.output).toEqual({ rows: 2 });
    expect(bench.world.writes).toHaveLength(2);
    await bench.project.close();
  });
});

it("a key cannot be reused for a different request", async () => {
  const bench = await open();
  await activate(bench, SOURCE.replace("properties: {}", 'properties: { note: { type: "string", default: "a" } }'));
  await bench.project.store.setExposed("sync", true);
  const agent = connect(bench);
  await agent.call("sync", { idempotency_key: "k" });
  await agent.call("sync", { idempotency_key: "k", note: "a" });
  await expect(agent.call("sync", { idempotency_key: "k", note: "b" })).rejects.toThrow(/already used with a different input/);
  expect(bench.world.writes).toHaveLength(2);
  await bench.project.close();
});

it("a slow run answers within the wait, and goes on", async () => {
  const bench = await open({ config: { mcp: { maxTools: 10, waitSeconds: 0.05 } } });
  await activate(bench);
  await bench.project.store.setExposed("sync", true);
  bench.world.before = (tool) => (tool === "sheet.append" ? new Promise((resolve) => setTimeout(resolve, 300)) : undefined);
  const agent = connect(bench);
  const answer = await agent.call("sync");
  expect(answer.status).toBe("running");
  await until(async () => (await agent.call("byrote_run_status", { run_id: answer.run_id! })).status === "completed", "the slow run");
  expect(bench.world.writes).toHaveLength(2);
  await bench.project.close();
});

it("past the limit it offers a search and a run tool instead", async () => {
  const bench = await open({ config: { mcp: { maxTools: 1, waitSeconds: 10 } } });
  for (const workflow of ["sync", "weekly-report"]) {
    await activate(bench, SOURCE, { workflow });
    await bench.project.store.setExposed(workflow, true);
  }
  const agent = connect(bench);
  expect(await agent.names()).toEqual(["byrote_search_workflows", "byrote_run_workflow", ...FIXED]);
  expect(await agent.call("byrote_search_workflows", { query: "the weekly numbers" })).toMatchObject([{ workflow: "weekly-report" }]);
  expect(await agent.call("byrote_run_workflow", { workflow: "weekly-report" })).toMatchObject({ status: "completed", output: { rows: 2 } });
  await bench.project.store.setExposed("sync", false);
  await bench.project.store.setExposed("weekly-report", false);
  await expect(agent.call("byrote_run_workflow", { workflow: "weekly-report" })).rejects.toThrow();
  await bench.project.close();
});

it("redacts secrets in outputs and errors", async () => {
  const bench = await open();
  await activate(bench, SOURCE.replace("{ rows: items.length }", '{ rows: items.length, note: "key " + items[0].id }'));
  await bench.project.store.setExposed("sync", true);
  const agent = connect(bench);
  // Built at run time so that no scanner mistakes this file for a leak.
  const secret = ["sk", "live", "abcdefghijklmnop1234"].join("_");
  bench.world.items = [{ id: secret, cents: 100 }];
  expect(JSON.stringify(await agent.call("sync"))).not.toContain(secret);
  bench.world.before = () => { throw new Error(`401 for ${secret}`); };
  const failed = await agent.call("sync").catch((error: Error) => ({ message: error.message }));
  expect(JSON.stringify(failed)).not.toContain(secret);
  expect(JSON.stringify(failed)).toContain("redacted");
  await bench.project.close();
});

describe("what an agent cannot do", () => {
  it("the whole list of tools is known, and none of them decides anything", async () => {
    const bench = await open();
    const agent = connect(bench);
    expect(await agent.names()).toEqual(FIXED);
    for (const tool of await agent.list()) expect(tool.name).not.toMatch(/approve|reject|activate|policy|expose|decide|config/);
    await bench.project.close();
  });

  it("calling every tool, with every hint of an approval, changes neither the active version, the approvals, the policy nor what is exposed", async () => {
    const bench = await open({ provider: stubProvider([{ source: SOURCE }]) });
    await addVersion(bench);
    const agent = connect(bench);
    const policy = JSON.stringify(bench.project.config.policy);
    for (const name of ["approve", "byrote_approve", "byrote_reject", "byrote_expose", "byrote_activate", "expose"]) {
      await expect(agent.call(name, { workflow: "sync" })).rejects.toThrow(/unknown tool/);
    }
    const extras = { workflow: "sync", recording: "sync", name: "sync", task: "t", run_id: "x", tool: "shop__list", arguments: {}, summary: "s", approved: true, by: "Ada", exposed: true, version: 1, policy: "allow", activate: true };
    for (const name of await agent.names()) await agent.call(name, extras).catch(() => undefined);
    // The agent's own one-call recording joined the compile, and disagrees with the first one: failing is right.
    expect(await agent.call("byrote_verify", { workflow: "sync" })).toMatchObject({ status: "failed" });
    expect((await bench.project.recordings("sync")).map((trace) => trace.calls.length)).toEqual([3]);
    const [workflow] = await bench.project.store.listWorkflows();
    expect(workflow).toMatchObject({ name: "sync", activeVersion: null, exposed: false });
    expect((await bench.project.store.listApprovals({})).every((item) => item.status === "pending")).toBe(true);
    expect(JSON.stringify(bench.project.config.policy)).toBe(policy);
    expect(bench.world.writes).toHaveLength(0);
    await bench.project.close();
  });

  it("cannot confirm its own writes while recording", async () => {
    const bench = await open({ config: { policy: { rules: [] } } });
    const agent = connect(bench);
    await expect(agent.call("byrote_record_call", { tool: "shop__list", arguments: {} })).rejects.toThrow(/byrote_record_start/);
    const started = await agent.call("byrote_record_start", { name: "nightly", task: "copy" });
    expect(started.tools).toHaveLength(4);
    expect(await agent.call("byrote_record_call", { tool: "shop__list", arguments: {} })).toMatchObject({ items: [{ id: "a" }, { id: "b" }] });
    await expect(agent.call("byrote_record_call", { tool: "mail__send", arguments: { to: "x", text: "y" } })).rejects.toThrow(/not allowed/);
    expect(bench.world.writes).toHaveLength(0);
    await agent.call("byrote_record_stop", { summary: "read the shop" });
    expect((await bench.project.store.getTrace("nightly"))?.calls).toHaveLength(2);
    await bench.project.close();
  });

  it("the CLI refuses to approve or expose when an agent says it is the one typing", () => {
    const dir = mkdtempSync(join(tmpdir(), "byrote-agent-cli-"));
    for (const mark of ["CLAUDECODE", "CODEX_THREAD_ID", "OPENCODE", "PI_CODING_AGENT"]) {
      for (const command of [["approve", "sync"], ["reject", "sync"], ["expose", "sync"]]) {
        const result = spawnSync(process.execPath, [bin, ...command], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, [mark]: "1" } });
        expect(result.stderr).toContain("only a person can");
        expect(result.status).toBe(1);
      }
    }
  });
});

it("byrote mcp speaks stdio, and ignores itself in an agent's .mcp.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "byrote-mcp-"));
  const server = join(import.meta.dirname, "fixtures/slow-server.mjs");
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { slow: { command: process.execPath, args: [server, dir] }, byrote: { command: "npx", args: ["-y", "byrote", "mcp"] }, local: { command: process.execPath, args: [bin, "mcp"] } } }));
  expect(Object.keys(loadConfig(dir).mcpServers)).toEqual(["slow"]);
  const client = new Client({ name: "some-agent", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], cwd: dir }));
  expect(client.getInstructions()).toContain("A person then approves it");
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(FIXED);
  await client.callTool({ name: "byrote_record_start", arguments: { name: "n", task: "read one" } });
  expect(await client.callTool({ name: "byrote_record_call", arguments: { tool: "slow__read", arguments: { n: 1 } } })).toMatchObject({ content: [{ text: '{"n":1}' }] });
  await client.close();
});
