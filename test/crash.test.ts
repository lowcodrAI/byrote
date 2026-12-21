import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Byrote, pinTools, ZERO_USAGE, type Json, type Run, type ToolDef, type Trace } from "./api.js";
import { buildModule, toolTypes } from "../src/compile/bundle.js";
import { DATABASES, PG, tenant, until } from "./helpers.js";

const bin = join(import.meta.dirname, "../bin/byrote.js");
const server = join(import.meta.dirname, "fixtures/slow-server.mjs");

const source = (write: string) => `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;
export default async function run(_: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  for (const n of [1, 2, 3]) {
    await tools.slow.${write}({ n });
    await tools.slow.read({ n });
  }
  return "done";
}
`;

/** A real project on disk, run through the real CLI in its own process, then killed with SIGKILL. */
async function project(database: "sqlite" | "postgres", write: "append" | "upsert", recorded: (tools: ToolDef[]) => ToolDef[] = (tools) => tools) {
  const dir = mkdtempSync(join(tmpdir(), "byrote-crash-"));
  writeFileSync(join(dir, "byrote.config.json"), JSON.stringify({
    tenant: tenant(), ...(database === "postgres" ? { database: PG } : {}),
    mcpServers: { slow: { command: process.execPath, args: [server, dir] } }, policy: { rules: [{ tool: "*", effect: "allow" }] },
  }));
  const app = await Byrote.open({ root: dir });
  const tools = recorded((await app.tools()).tools());
  const trace: Trace = {
    id: "trc_crash", name: "crash", task: "Three writes, each followed by a read", source: "test", model: "test", startedAt: Date.now(), durationMs: 1, usage: ZERO_USAGE, costUsd: 0, turns: 1, finalText: "", tools,
    calls: [1, 2, 3].flatMap((n, i) => [
      { seq: i * 2, tool: `slow.${write}`, effect: "write" as const, args: { n }, output: { n }, startedAt: 0, durationMs: 1 },
      { seq: i * 2 + 1, tool: "slow.read", effect: "read" as const, args: { n }, output: { n }, startedAt: 0, durationMs: 1 },
    ]),
  };
  await app.store.saveTrace(trace);
  const permissions = pinTools(trace);
  const built = buildModule(source(write), toolTypes(permissions));
  await app.store.createVersion({
    workflow: "crash", source: source(write), js: built.module!.js, traceId: trace.id, parentVersion: null, generatedBy: "test",
    envelope: { name: "crash", trigger: { type: "manual" }, inputSchema: built.module!.inputSchema, permissions, policy: [], limits: app.config.limits },
  });
  const { approvalId } = await app.verify("crash");
  await app.decide(approvalId!, { approved: true, by: "Ada" });
  await app.close();

  // Someone testing through an agent must not trip the check that only people approve.
  const { CLAUDECODE: _1, CODEX_THREAD_ID: _2, CODEX_SANDBOX: _3, OPENCODE: _4, PI_CODING_AGENT: _5, ...rest } = process.env;
  const env = { ...rest, NO_COLOR: "1" };
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: dir, env, encoding: "utf8", timeout: 25_000 });
  return {
    dir, cli,
    writes: () => (existsSync(join(dir, "writes.jsonl")) ? readFileSync(join(dir, "writes.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { n: number }).n) : []),
    async killAt(stall: string): Promise<string> {
      writeFileSync(join(dir, `stall-${stall}`), "");
      const child = spawn(process.execPath, [bin, "run", "crash"], { cwd: dir, env, stdio: "ignore" });
      await until(async () => existsSync(join(dir, "stalled")), `the stall at ${stall}`);
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
      rmSync(join(dir, `stall-${stall}`));
      const [line] = cli("runs", "crash").stdout.trim().split("\n");
      return line!.match(/run_\w+/)![0];
    },
    run: (id: string) => (JSON.parse(cli("timeline", id, "--json").stdout) as { run: Run & { output: Json }; steps: { name: string; status: string }[] }),
  };
}

describe.each(DATABASES)("kill -9 on %s", (database) => {
  it("between two steps: finished writes are not repeated", async () => {
    const p = await project(database, "append");
    const id = await p.killAt("read-2");
    expect(p.writes()).toEqual([1, 2]);
    const resumed = p.cli("resume", id);
    expect(resumed.stdout + resumed.stderr).toContain("done in");
    expect(p.writes()).toEqual([1, 2, 3]);
    expect(p.run(id).run).toMatchObject({ status: "completed", output: "done", attempts: 2 });
  });

  it("in the middle of a write: a person is asked, and the write is not sent twice", async () => {
    const p = await project(database, "append");
    const id = await p.killAt("append-2");
    expect(p.writes()).toEqual([1, 2]);
    const resumed = p.cli("resume", id);
    expect(resumed.stdout).toContain("Did slow.append happen?");
    expect(p.run(id).run.status).toBe("waiting");
    expect(p.writes()).toEqual([1, 2]);
    const approval = resumed.stdout.match(/apr_\w+/)![0];
    expect(p.cli("approve", approval, "--by", "Ada", "--already-done", "--output", '{"n":2}').stdout).toContain("done in");
    expect(p.writes()).toEqual([1, 2, 3]);
  });

  it("in the middle of a write that only the recording calls idempotent: a person is asked all the same", async () => {
    const p = await project(database, "append", (tools) => tools.map((tool) => (tool.name === "slow.append" ? { ...tool, idempotent: true } : tool)));
    const id = await p.killAt("append-2");
    expect(p.writes()).toEqual([1, 2]);
    expect(p.cli("resume", id).stdout).toContain("Did slow.append happen?");
    expect(p.writes()).toEqual([1, 2]);
  });

  it("in the middle of an idempotent write: it is retried with the same key", async () => {
    const p = await project(database, "upsert");
    const id = await p.killAt("upsert-2");
    expect(p.writes()).toEqual([1, 2]);
    expect(p.cli("resume", id).stdout).toContain("done in");
    expect(p.writes()).toEqual([1, 2, 3]);
  });
});
