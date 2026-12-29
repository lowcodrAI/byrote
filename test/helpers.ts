import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  Byrote, guarded, pinTools, ZERO_USAGE, type AgentRequest, type AgentResult, type Approval, type Config, type Json, type LlmProvider, type Run, type ToolDef, type ToolTransport, type Trace, type TraceCall, type Trigger, type WorkflowVersion,
} from "./api.js";
import { buildModule, toolTypes } from "../src/compile/bundle.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import type { PinnedTool } from "../src/types.js";

export const PG = process.env.BYROTE_TEST_DATABASE_URL;
/** Every suite that touches storage runs on SQLite, and on Postgres when one is available. */
export const DATABASES = PG ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const tool = (name: string, effect: "read" | "write", inputSchema: object, idempotent = false): ToolDef =>
  ({ name, server: name.split(".")[0]!, tool: name.split(".")[1]!, effect, idempotent, inputSchema: inputSchema as ToolDef["inputSchema"] });

/** A small outside world. `sent` is the truth about what left the building. */
export class World {
  readonly sent: { tool: string; args: Json; key?: string }[] = [];
  items: Json[] = [{ id: "a", cents: 1200 }, { id: "b", cents: 3450 }];
  /** Runs before a tool answers: throw here to break it. */
  before: (tool: string, args: Json) => void | Promise<void> = () => undefined;
  readonly tools: ToolDef[] = [
    tool("shop.list", "read", object({})),
    tool("sheet.append", "write", object({ id: { type: "string" }, euros: { type: "number" } })),
    tool("sheet.upsert", "write", object({ id: { type: "string" }, euros: { type: "number" } }), true),
    tool("mail.send", "write", object({ to: { type: "string" }, text: { type: "string" } })),
  ];

  readonly transport: ToolTransport = guarded(this.tools, async (def, args, key) => {
    await this.before(def.name, args);
    this.sent.push({ tool: def.name, args, ...(key ? { key } : {}) });
    return this.answer(def.name);
  });

  answer(name: string): Json {
    return name === "shop.list" ? { items: this.items } : { ok: true };
  }
  get writes() {
    return this.sent.filter((call) => call.tool !== "shop.list");
  }
}

export const SOURCE = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { items } = await tools.shop.list({});
  for (const item of items) await tools.sheet.append({ id: item.id, euros: item.cents / 100 });
  return { rows: items.length };
}
`;

export function traceOf(world: World, calls: [tool: string, args: Json, output?: Json][], name = "sync"): Trace {
  return {
    id: `trc_${randomBytes(6).toString("hex")}`, name, task: "Copy the shop's items to the sheet, in euros.", source: "test", model: "test-model",
    startedAt: Date.parse("2026-12-01T07:00:00Z"), durationMs: 12_000, usage: { ...ZERO_USAGE, inputTokens: 9000, outputTokens: 1000 }, costUsd: 0.05, turns: 4, finalText: "done",
    tools: world.tools,
    calls: calls.map(([toolName, args, output], seq): TraceCall => ({
      seq, tool: toolName, effect: world.tools.find((t) => t.name === toolName)!.effect, args, output: output ?? world.answer(toolName), startedAt: 0, durationMs: 1,
    })),
  };
}

/** What the agent did on the day of the recording, for SOURCE. */
export const standardTrace = (world: World, name?: string): Trace => traceOf(world, [
  ["shop.list", {}], ["sheet.append", { id: "a", euros: 12 }], ["sheet.append", { id: "b", euros: 34.5 }],
], name);

export interface Bench {
  world: World;
  project: Byrote;
  trace: Trace;
}

export const tenant = (): string => `t_${randomBytes(5).toString("hex")}`;

export async function open(options: {
  database?: "sqlite" | "postgres"; world?: World; config?: Partial<Config>; provider?: LlmProvider; trace?: (world: World) => Trace;
  gate?: <T>(fn: () => Promise<T>) => Promise<T>;
} = {}): Promise<Bench> {
  const world = options.world ?? new World();
  const root = mkdtempSync(join(tmpdir(), "byrote-test-"));
  const project = await Byrote.open({
    root, transport: world.transport, provider: options.provider ?? stubProvider([]), ...(options.gate ? { gate: options.gate } : {}),
    config: {
      tenant: tenant(), policy: { rules: [{ tool: "*", effect: "allow" }] },
      ...(options.database === "postgres" ? { database: PG! } : {}),
      ...options.config,
    },
  });
  const trace = (options.trace ?? standardTrace)(world);
  await project.store.saveTrace(trace);
  return { world, project, trace };
}

export async function addVersion(bench: Bench, source = SOURCE, options: { trigger?: Trigger; workflow?: string; pin?: (tools: PinnedTool[]) => void } = {}): Promise<WorkflowVersion> {
  const permissions = pinTools(bench.trace);
  options.pin?.(permissions);
  const built = buildModule(source, toolTypes(permissions));
  if (!built.module) throw new Error(built.problems.join("\n"));
  return bench.project.store.createVersion({
    workflow: options.workflow ?? bench.trace.name, source, js: built.module.js, traceId: bench.trace.id, parentVersion: null, generatedBy: "test",
    envelope: {
      name: bench.trace.name, trigger: options.trigger ?? { type: "manual" }, inputSchema: built.module.inputSchema, permissions, policy: [],
      limits: bench.project.config.limits ?? DEFAULT_LIMITS,
    },
  });
}

/** Through the front door: verified against the recording, then approved by a named person. */
export async function activate(bench: Bench, source = SOURCE, options: Parameters<typeof addVersion>[2] = {}): Promise<WorkflowVersion> {
  const version = await addVersion(bench, source, options);
  const { report, approvalId } = await bench.project.verify(version.workflow, { version: version.version });
  if (!approvalId) throw new Error(`not verified: ${JSON.stringify(report.checks, null, 2)}`);
  await bench.project.decide(approvalId, { approved: true, by: "Ada" });
  return version;
}

export async function runOnce(bench: Bench, input: Json = {}) {
  const runtime = await bench.project.runtime();
  return runtime.wait((await runtime.start(bench.trace.name, input)).id);
}

/** Answers from a list, and remembers what it was asked. */
export function stubProvider(answers: (Json | ((prompt: string) => Json))[], agent?: LlmProvider["runAgent"]): LlmProvider & { prompts: string[] } {
  const prompts: string[] = [];
  const result = (json: Json) => ({ text: JSON.stringify(json), json, usage: { ...ZERO_USAGE, inputTokens: 100, outputTokens: 20 }, costUsd: 0.001, durationMs: 5, model: "stub" });
  return {
    id: "stub", model: "stub", prompts,
    async complete({ prompt }) {
      prompts.push(prompt);
      const next = answers.length > 1 ? answers.shift()! : answers[0];
      if (next === undefined) throw new Error("the stub model was not expected to be called");
      return result(typeof next === "function" ? next(prompt) : next);
    },
    runAgent: agent ?? (async () => { throw new Error("no agent here"); }),
  };
}

export async function until<T>(check: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

/** A scripted agent: each round runs `plan` with the tools it was given, and ends with the text it returns. */
export function stubAgent(plan: (request: AgentRequest, round: number) => Promise<string>) {
  let rounds = 0;
  return stubProvider([], async (request): Promise<AgentResult> => {
    const text = await plan(request, ++rounds);
    return { text, json: null, usage: ZERO_USAGE, costUsd: 0, durationMs: 1, model: "stub-agent", turns: 1 };
  });
}

/** SOURCE with an agent step after the rows. */
export const WITH_AGENT = SOURCE.replace("{ tools }", "{ tools, agent }").replace("return {", 'await agent({ name: "rest", task: "Append the rest" });\n  return {');

/** The id of a row a sheet tool was given. */
export const rowOf = (args: Json): string => (args as { id: string }).id;

/** The one question a person is asked now. */
export async function question(bench: Bench): Promise<Approval> {
  const pending = await bench.project.store.listApprovals({ status: "pending" });
  if (pending.length !== 1) throw new Error(`expected one question, found ${pending.length}`);
  return pending[0]!;
}

/** Answers it, and waits until the run has ended or asks again. */
export async function answer(bench: Bench, run: Run, decision: { approved: boolean; response?: Json }): Promise<Run> {
  await (await bench.project.runtime()).decide((await question(bench)).id, { by: "Ada", ...decision });
  return until(async () => {
    const now = (await bench.project.store.getRun(run.id))!;
    return now.status === "completed" || now.status === "failed" || (now.status === "waiting" && (await bench.project.store.isAsking(run.id))) ? now : null;
  }, "the run to go on");
}

/** The processor time this thread spends on `work`. For a bound that has to hold on a busy machine too, where the clock says nothing. */
export function processorMs(work: () => void): number {
  const now = () => (process.threadCpuUsage ?? process.cpuUsage)();
  const before = now();
  work();
  const after = now();
  return (after.user - before.user + after.system - before.system) / 1000;
}
