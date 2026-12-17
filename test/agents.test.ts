import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENTS, type AgentId } from "../src/agents/index.js";
import { Reading } from "../src/agents/agent.js";
import { buildModule, toolTypes } from "../src/compile/bundle.js";
import { pinTools } from "../src/compile/compile.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import { Store } from "../src/store.js";
import type { Trace } from "../src/types.js";
import { verify } from "../src/verify/verify.js";

// Real runs, kept by `node bench/agent.mjs --save`. No key and no agent is needed to check them again.
const dir = join(import.meta.dirname, "fixtures/agents");

describe.each(readdirSync(dir) as AgentId[])("%s", (id) => {
  const file = (name: string) => readFileSync(join(dir, id, name), "utf8");
  const trace = JSON.parse(file("trace.json")) as Trace;

  it("reads the text, tokens, cost and turns out of what the CLI really printed", () => {
    const reading = new Reading();
    for (const line of file("output.jsonl").split("\n")) AGENTS[id].read(line, reading);
    expect(reading).toMatchObject({ usage: trace.usage, costUsd: trace.costUsd, turns: trace.turns, error: null, foreign: [] });
    expect(reading.text).toBe(trace.finalText);
  });

  it("its recording and the module compiled from it still verify", async () => {
    const source = file("workflow.ts");
    const permissions = pinTools(trace);
    const built = buildModule(source, toolTypes(permissions));
    expect(built.problems).toEqual([]);
    const store = await Store.open(":memory:", "test");
    const version = await store.createVersion({
      workflow: trace.name, source, js: built.module!.js, traceId: null, parentVersion: null, generatedBy: id,
      envelope: { name: trace.name, trigger: { type: "manual" }, inputSchema: built.module!.inputSchema, permissions, policy: [], limits: DEFAULT_LIMITS },
    });
    const report = await verify({ version, traces: [trace], config: { policy: { rules: [] }, sandbox: { driver: "auto" } } as never, llm: async () => { throw new Error("no model here"); } });
    expect(report.checks.filter((check) => check.status === "fail")).toEqual([]);
    await store.close();
  });
});

it("a tool of the agent's own is noticed", () => {
  const reading = new Reading();
  AGENTS.codex.read(JSON.stringify({ type: "item.completed", item: { id: "1", type: "command_execution", status: "completed" } }), reading);
  AGENTS.pi.read(JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: false }), reading);
  expect(reading.foreign).toEqual(["command_execution", "bash"]);
});
