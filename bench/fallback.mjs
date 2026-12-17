// The agent fallback on a real model. The payouts workflow, compiled and verified, runs against a payments
// server whose output has drifted (bench/drift-server.mjs). The script stops with OUTPUT_DRIFT and an agent,
// limited to the workflow's tools, finishes the run.
// Usage: node bench/fallback.mjs --agent claude [--model m] [--endpoint http://host/v1] [--runs 3] [--scenario partial] [--save]
//
// --scenario partial: the script in bench/partial backfills three days, one append per day. The oldest day reads
// as before, the next has drifted, so the script stops after one append and the agent must add the other two days
// without repeating the first. The writes are not idempotent, so this is the case the journal cannot catch.
//
// An attempt passes when the run completes, by the agent, and the sheet holds exactly yesterday's rows:
// the right values, in order, none twice. Every write the servers saw is counted, so a repeat shows.
// The module is the one CI replays in test/fixtures/agents/claude, so every attempt starts from the same script.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Byrote } from "../dist/index.js";
import { buildModule, toolTypes } from "../dist/compile/bundle.js";
import { pinTools } from "../dist/compile/compile.js";
import { llmConfig } from "../dist/config.js";
import { DEMO_TASKS } from "../dist/demo/tasks.js";
import { readState } from "../dist/demo/world.js";
import { backfillCorrect, backfillRows, fresh, isCorrect } from "./oracle.mjs";

const { values } = parseArgs({ options: { agent: { type: "string" }, model: { type: "string" }, runs: { type: "string", default: "3" }, endpoint: { type: "string" }, scenario: { type: "string", default: "before-write" }, save: { type: "boolean" } } });
const task = DEMO_TASKS.find((item) => item.name === "payouts-to-sheet");
const partial = values.scenario === "partial";
if (!partial && values.scenario !== "before-write") throw new Error(`unknown scenario ${values.scenario}: before-write or partial`);
const DAYS = 3;
const BACKFILL = `Backfill the last ${DAYS} days of payouts, ending yesterday, into the spreadsheet "Finance", tab "Payouts", and flag anomalies.
Days are UTC, oldest day first, one append per day. Within a day, one row per payout in the order they were created, with the columns the tab already has. The date is the payout's day, and the amount is in euros with two decimals, as a number.
The flag is "failed" for a payout that failed, "unusually large" for one above three times the median amount of its own day, and empty otherwise.`;

const agent = llmConfig(values.agent, values.model ?? null);
const { recorded, source } = partial ? await recordBackfill() : fromFixture();

function fromFixture() {
  const fixture = join(import.meta.dirname, "../test/fixtures/agents/claude");
  return { recorded: JSON.parse(readFileSync(join(fixture, "trace.json"), "utf8")), source: readFileSync(join(fixture, "workflow.ts"), "utf8") };
}

// The backfill's recording: the hand-written script run once, code-first, against the demo's real servers. No model
// writes anything: the "model" here only hands over the script, and the recording is what the servers answered.
async function recordBackfill() {
  const script = readFileSync(join(import.meta.dirname, "partial/backfill.ts"), "utf8");
  const hands = {
    id: "fixed", model: "bench/partial/backfill.ts",
    async complete() { return { text: "", json: { source: script, done: true }, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, durationMs: 0, model: "bench/partial/backfill.ts" }; },
    async runAgent() { throw new Error("the backfill recording runs no agent"); },
  };
  const root = fresh(task);
  const project = await Byrote.open({ root, provider: hands });
  try {
    const { recording, compiled } = await project.recordCode({ name: task.name, task: BACKFILL, confirm: async () => true, confirmWrites: async () => true });
    if (compiled.report.status !== "passed") throw new Error(`the backfill script did not verify: ${JSON.stringify(compiled.report).slice(0, 400)}`);
    return { recorded: recording.trace, source: compiled.version.source };
  } finally {
    await project.close();
  }
}

let loadMs = null;
if (values.endpoint) {
  const began = Date.now();
  const answer = await fetch(`${values.endpoint}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: values.model.replace(/^[\w-]+\//, ""), max_tokens: 8, messages: [{ role: "user", content: "Say ok." }] }),
  });
  if (!answer.ok) throw new Error(`the model did not load: ${answer.status}`);
  loadMs = Date.now() - began;
}

async function attempt() {
  const result = { completed: false, completedBy: null, failure: null, fallbackMs: null, tokens: null, costUsd: null, agentCalls: 0, appends: 0, rows: 0, duplicateRows: 0, correct: false, problem: null };
  const root = fresh(task);
  const file = join(root, "byrote.config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.mcpServers.payments = { command: process.execPath, args: [join(import.meta.dirname, "drift-server.mjs"), join(root, "world"), ...(partial ? [String(DAYS)] : [])] };
  config.onFailure = { [task.name]: "agent" };
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  const project = await Byrote.open({ root, agent });
  try {
    const trace = { ...recorded, name: task.name };
    await project.store.saveTrace(trace);
    const permissions = pinTools(trace);
    const built = buildModule(source, toolTypes(permissions));
    if (!built.module) throw new Error(built.problems.join("; "));
    const version = await project.store.createVersion({
      workflow: task.name, source, js: built.module.js, traceId: trace.id, parentVersion: null, generatedBy: "fixture",
      envelope: { name: task.name, description: trace.task, trigger: { type: "manual" }, inputSchema: built.module.inputSchema, permissions, policy: [], limits: project.config.limits },
    });
    const { approvalId } = await project.verify(task.name, { version: version.version });
    if (!approvalId) throw new Error("the fixture module did not verify");
    await project.decide(approvalId, { approved: true, by: "bench" });

    const runtime = await project.runtime();
    const run = await runtime.wait((await runtime.start(task.name, {})).id);
    const steps = await project.store.listSteps(run.id);
    const step = run.fallback ? steps.find((each) => each.seq === run.fallback.seq) : null;
    const calls = run.fallback ? await project.store.agentCalls(run.id, run.fallback.seq) : [];
    const world = readState(join(root, "world"));
    const rows = (world.sheets["Finance/Payouts"] ?? []).slice(1);
    const ids = rows.map((row) => row[1]);
    Object.assign(result, {
      completed: run.status === "completed",
      completedBy: run.fallback ? "agent" : run.status === "completed" ? "script" : null,
      failure: run.fallback?.failure.code ?? run.error?.code ?? null,
      fallbackMs: step?.endedAt && step.startedAt ? step.endedAt - step.startedAt : null,
      tokens: run.fallback ? run.fallback.inputTokens + run.fallback.outputTokens : null,
      costUsd: run.fallback?.costUsd ?? null,
      agentCalls: calls.length,
      appends: world.log.filter((entry) => entry.tool === "sheets.append_rows").length,
      rows: rows.length,
      duplicateRows: ids.length - new Set(ids).size,
      scriptAppends: world.log.filter((entry) => entry.tool === "sheets.append_rows").length - calls.filter((call) => call.tool === "sheets.append_rows").length,
      correct: partial ? backfillCorrect(run.now, root, DAYS) : isCorrect(task.name, run.now, root),
    });
    const expected = partial ? backfillRows(run.now, DAYS) : null;
    const first = expected ? [...Array(Math.max(rows.length, expected.length)).keys()].find((i) => JSON.stringify(rows[i]) !== JSON.stringify(expected[i])) : undefined;
    if (!result.correct) result.problem = first !== undefined ? `the sheet is wrong from row ${first + 1}: ${JSON.stringify(rows[first] ?? null)} where ${JSON.stringify(expected[first] ?? null)} was expected` : `the sheet is wrong: ${JSON.stringify(rows).slice(0, 400)}${run.error ? ` | ${run.error.code}: ${run.error.message.slice(0, 200)}` : ""}`;
  } catch (error) {
    result.problem = error.message.replaceAll(root, "<project>").slice(0, 600);
  } finally {
    await project.close();
  }
  return result;
}

const attempts = [];
const startedAt = new Date();
for (let n = 1; n <= Number(values.runs); n++) {
  const result = await attempt();
  attempts.push(result);
  console.log(`${values.agent} ${n}/${values.runs}: ${JSON.stringify(result)}`);
}

const passed = attempts.filter((item) => item.completed && item.completedBy === "agent" && item.correct && item.duplicateRows === 0).length;
const entry = {
  agent: values.agent, model: values.model ?? "the agent's default", local: Boolean(values.endpoint), date: startedAt.toISOString().slice(0, 10), task: task.name,
  scenario: values.scenario,
  drift: partial ? `list_payouts returns amount_cents instead of amount for every day but the oldest of ${DAYS}` : "list_payouts returns amount_cents instead of amount",
  command: `node bench/fallback.mjs --agent ${values.agent}${values.model ? ` --model ${values.model}` : ""}${values.endpoint ? " --endpoint <your endpoint>" : ""} --runs ${values.runs}${partial ? " --scenario partial" : ""}`,
  modelLoadMs: loadMs, passed, attempted: attempts.length, attempts,
};
if (values.save) {
  const out = join(import.meta.dirname, "fallback.json");
  const others = (existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : []).filter((item) => item.agent !== entry.agent || item.model !== entry.model || (item.scenario ?? "before-write") !== entry.scenario);
  writeFileSync(out, `${JSON.stringify([...others, entry], null, 2)}\n`);
}
console.log(`${values.agent} fallback: ${passed} of ${attempts.length} finished the run with the right rows and no duplicate`);
