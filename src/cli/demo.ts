import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS, installedAgents } from "../agents/index.js";
import { newId } from "../canonical.js";
import { buildModule, toolTypes } from "../compile/bundle.js";
import { pinTools } from "../compile/compile.js";
import { CONFIG_FILE, DEFAULT_LIMITS, type LlmConfig } from "../config.js";
import { Byrote } from "../byrote.js";
import { DEMO_TASKS, demoTask, type DemoTask } from "../demo/tasks.js";
import { ByroteError } from "../errors.js";
import { readRecordingFile } from "../record/file.js";
import { receipt } from "../report/report.js";
import type { Envelope, Trace, WorkflowVersion } from "../types.js";
import { finish, recordCommand, showVerdict } from "./main.js";
import { QUICKJS_NOTE, checkLine, confirm, highlight, ink, receiptLines, say, title } from "./ui.js";

const server = fileURLToPath(new URL("../demo/server.js", import.meta.url));
const examples = fileURLToPath(new URL("../../examples/", import.meta.url));

/** A folder wired to the local demo servers, ready for any command. */
export function setUpDemo(dir: string, task: DemoTask): void {
  mkdirSync(dir, { recursive: true });
  const config = join(dir, CONFIG_FILE);
  if (existsSync(config)) return;
  writeFileSync(config, `${JSON.stringify({
    mcpServers: Object.fromEntries(task.servers.map((name) => [name, { command: process.execPath, args: [server, name, join(dir, "world")] }])),
    policy: { rules: task.servers.map((name) => ({ tool: `${name}.*`, effect: "allow", reason: "demo servers only touch this folder" })) },
  }, null, 2)}\n`);
}

export async function demo(options: { name: string; live: boolean; yes: boolean; dir?: string; agent?: LlmConfig }): Promise<number> {
  const task = demoTask(options.name);
  if (!task) throw new ByroteError("NOT_FOUND", `there is no demo called ${options.name}. Pick one of: ${DEMO_TASKS.map((item) => item.name).join(", ")}`);
  const dir = resolve(options.dir ?? join("byrote-demo", task.name));
  if (options.agent && !options.live) throw new ByroteError("CONFIG", "--agent needs --live: without it the demo replays a stored recording");
  const usesModel = options.live || task.needsModel === true;
  if (usesModel && !process.env.ANTHROPIC_API_KEY && installedAgents().length === 0) {
    throw new ByroteError("CONFIG", `${options.live ? "--live" : `the ${task.name} demo`} calls a model, and none is set up. Sign in to one of ${Object.keys(AGENTS).join(", ")}, or set ANTHROPIC_API_KEY. Without either, try: byrote demo payouts-to-sheet`);
  }
  setUpDemo(dir, task);
  say(ink.dim(`${task.servers.join(" and ")}: local stand-ins that speak MCP. Nothing leaves this machine${usesModel ? ", except calls to the model" : ""}.`));
  const project = await Byrote.open({ root: dir, ...(options.agent ? { agent: options.agent } : {}) });
  try {
    let version: WorkflowVersion;
    if (options.live) {
      await recordCommand(project, task.name, task.task, true);
      title("compile", `${task.name} · an agent's work → 1 module`);
      const result = await project.compile(task.name);
      version = result.version;
      say(highlight(version.source));
    } else {
      const trace = { ...readRecordingFile(readFileSync(join(examples, task.name, "trace.json"), "utf8"))!, id: newId("trc") };
      await project.store.saveTrace(trace);
      title("record", `${task.name} · ${trace.model}, recorded ${new Date(trace.startedAt).toISOString().slice(0, 10)}`);
      for (const call of trace.calls) say(`${ink.ok("→")} ${ink.bold(call.tool)}${call.effect === "write" ? ink.accent("  write") : ""}`);
      version = await loadExample(project, task, trace);
      title("compile", "the module a model wrote from that recording");
      say(highlight(version.source));
    }

    title("verify", `${task.name} v${version.version} · no model grades this`);
    const { report, approvalId } = await project.verify(task.name, { version: version.version, live: true, onCheck: checkLine });
    if ((await showVerdict(project, report, approvalId)) !== 0) return 1;
    if (report.driver === "quickjs") say(ink.dim(QUICKJS_NOTE));
    say();
    if (!options.yes && !(await confirm(`Approve v${version.version} for this demo?`))) {
      say(ink.dim("Stopped before activation: nothing runs without a person's approval (--yes answers for you)."));
      return 0;
    }
    await project.decide(approvalId!, { approved: true, by: options.yes ? "demo --yes" : "you" });

    const runtime = await project.runtime();
    const run = await runtime.start(task.name, {});
    title("run", `${task.name} v${version.version} · ${run.id}`);
    const code = await finish(project, run.id, false);
    if (code !== 0) return code;
    const measured = await receipt(project.store, task.name);
    say();
    if (measured) receiptLines(measured).forEach((line) => say(line));
    say();
    say(ink.dim(`What it wrote is in ${join(dir, "world")}. Every command works from ${dir}.`));
    return 0;
  } finally {
    await project.close();
  }
}

async function loadExample(project: Byrote, task: DemoTask, trace: Trace): Promise<WorkflowVersion> {
  const source = readFileSync(join(examples, task.name, "workflow.ts"), "utf8");
  const permissions = pinTools(trace);
  const built = buildModule(source, toolTypes(permissions));
  if (!built.module) throw new ByroteError("SCRIPT_ERROR", built.problems.join("\n"));
  const envelope: Envelope = {
    name: task.name, description: trace.task.slice(0, 500), trigger: { type: "cron", schedule: "0 7 * * *", timezone: "UTC" }, inputSchema: built.module.inputSchema, permissions, policy: [], limits: DEFAULT_LIMITS,
  };
  return project.store.createVersion({
    workflow: task.name, source, js: built.module.js, envelope, traceId: trace.id, parentVersion: null, generatedBy: `example, compiled by ${trace.model}`,
  });
}
