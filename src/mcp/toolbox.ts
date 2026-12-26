import type { Byrote } from "../byrote.js";
import { canonical, redact } from "../canonical.js";
import { ByroteError } from "../errors.js";
import { Recorder } from "../record/recorder.js";
import type { Json, JsonSchema, Run, Trace, VerificationReport, WorkflowVersion } from "../types.js";
import { exposedName, type McpTool, type Toolset } from "./serve.js";

interface Workflow {
  name: string;
  tool: string;
  description: string;
  inputSchema: JsonSchema;
}

/**
 * Everything an agent can reach over MCP. There is deliberately nothing here that approves,
 * rejects, activates, exposes a workflow or touches the policy: the toolbox below is written
 * against this interface and never sees the project itself.
 */
export interface AgentAccess {
  exposed(): Promise<Workflow[]>;
  start(workflow: string, input: Json, key: string | null): Promise<Run>;
  /** Waits for a run to finish or stop, up to the configured time. */
  settle(runId: string): Promise<Run>;
  /** A run of an exposed workflow, or null. */
  run(runId: string): Promise<{ run: Run; waitingFor: { id: string; title: string }[] } | null>;
  recorder(): Promise<Recorder>;
  saveTrace(trace: Trace): Promise<void>;
  compile(recording: string): Promise<{ version: WorkflowVersion; report: VerificationReport }>;
  verify(workflow: string): Promise<{ version: WorkflowVersion; report: VerificationReport; approvalId: string | null }>;
  maxTools: number;
}

export function agentAccess(project: Byrote, options: { allowWrites: boolean }): AgentAccess {
  const { store, config } = project;
  const exposed = async (): Promise<Workflow[]> => {
    const active = (await store.listWorkflows()).filter((workflow) => workflow.exposed && workflow.activeVersion !== null);
    return Promise.all(active.map(async ({ name, activeVersion }) => {
      const { envelope } = await store.getVersion(name, activeVersion!);
      return { name, tool: toolName(name), description: envelope.description ?? `Runs the ${name} workflow.`, inputSchema: envelope.inputSchema };
    }));
  };
  return {
    exposed, maxTools: config.mcp.maxTools,
    async start(workflow, input, key) {
      const runtime = await project.runtime();
      const run = await runtime.start(workflow, input, { trigger: "mcp", ...(key ? { dedupeKey: `mcp:${key}` } : {}) });
      if (key && canonical(withDefaults(run, input)) !== canonical(run.input)) {
        throw new ByroteError("INPUT_INVALID", `idempotency key "${key}" was already used with a different input, by ${run.id}`);
      }
      return run;
    },
    async settle(runId) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<null>((resolve) => (timer = setTimeout(resolve, config.mcp.waitSeconds * 1000, null)));
      const done = await Promise.race([(await project.runtime()).wait(runId), timeout]);
      clearTimeout(timer);
      return done ?? (await store.getRun(runId))!;
    },
    async run(runId) {
      const run = await store.getRun(runId);
      if (!run || !(await exposed()).some((workflow) => workflow.name === run.workflow)) return null;
      const pending = await store.listApprovals({ status: "pending" });
      return { run, waitingFor: pending.filter((item) => item.runId === runId).map(({ id, title }) => ({ id, title })) };
    },
    // Nobody who could say yes is listening: an agent must not confirm its own writes.
    recorder: async () => new Recorder(await project.tools(), config, async () => options.allowWrites),
    saveTrace: (trace) => store.saveTrace(trace),
    compile: (recording) => project.compile(recording),
    verify: (workflow) => project.verify(workflow, { live: true }),
  };
}

export const toolName = (workflow: string): string => workflow.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 60);

/** The run's input has the schema's defaults filled in; give the new input the same ones before comparing. */
const withDefaults = (run: Run, input: Json): Json => ({ ...(run.input as object), ...(input as object) }) as Json;

const KEY = "idempotency_key";
const KEY_SCHEMA = { type: "string", description: "Optional. Reuse the same key when retrying the same request: the original run is returned and nothing is written twice. Without it, every call is a new run." };
const text = (description: string) => ({ type: "string", description });
const object = (properties: Record<string, unknown>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false }) as JsonSchema;

interface Entry extends McpTool {
  run(args: Record<string, Json>): Promise<Json>;
}

export const INSTRUCTIONS =
  "byrote turns a task you did once into a tested workflow that runs without a model. If one of its workflow tools fits the request, call it instead of doing the steps yourself. " +
  "To make a new one: byrote_record_start, do the task with byrote_record_call, byrote_record_stop, byrote_compile, byrote_verify. A person then approves it in their own terminal. You cannot, so tell them the command you were given.";

export function toolbox(access: AgentAccess): Toolset {
  let recording: { name: string; task: string; startedAt: number; recorder: Recorder } | null = null;

  const report = async (run: Run): Promise<Json> => {
    const found = await access.run(run.id);
    const base = { run_id: run.id, workflow: run.workflow, version: run.version };
    if (run.status === "completed") return { ...base, status: "completed", output: run.output };
    if (run.status === "failed") return { ...base, status: "failed", error: run.error && { code: run.error.code, step: run.error.step ?? null, message: run.error.message } };
    if (run.status !== "waiting") return { ...base, status: "running", next: `Call byrote_run_status with run_id ${run.id} to see how it ends.` };
    return {
      ...base, status: "waiting for approval",
      waiting_for: (found?.waitingFor ?? []).map(({ id, title }) => ({ what: title, a_person_runs: `byrote approve ${id}` })),
      next: "A person has to decide this in their own terminal. Do not start the workflow again: check this run later with byrote_run_status.",
    };
  };
  const launch = async (workflow: string, input: Json, key: Json | undefined): Promise<Json> => {
    const run = await access.start(workflow, input, typeof key === "string" && key ? key : null);
    return report(await access.settle(run.id));
  };
  const checks = ({ checks: all }: VerificationReport): Json => all.map(({ title, status, detail }) => ({ check: title, status, ...(detail ? { detail } : {}) }));

  const fixed: Entry[] = [
    {
      name: "byrote_run_status", readOnly: true, description: "How a run is doing: completed with its output, failed, running, or waiting for a person.",
      inputSchema: object({ run_id: text("The run_id a workflow call returned") }, ["run_id"]),
      async run({ run_id }) {
        const found = await access.run(String(run_id));
        if (!found) throw new ByroteError("NOT_FOUND", `there is no run ${String(run_id)} of an exposed workflow`);
        return report(found.run);
      },
    },
    {
      name: "byrote_record_start", readOnly: false, description: "Start recording a recurring task, so it can become a workflow. Returns the tools to do it with. Only calls made through byrote_record_call are recorded.",
      inputSchema: object({ name: text("Short name, like payouts-to-sheet"), task: text("The task in the user's words, with every rule that matters") }, ["name", "task"]),
      async run({ name, task }) {
        if (recording) throw new ByroteError("STATE", `already recording ${recording.name}: call byrote_record_stop first`);
        if (!/^[a-z0-9][a-z0-9-_]{0,59}$/i.test(String(name))) throw new ByroteError("INPUT_INVALID", "use letters, digits, - and _ in the name");
        const recorder = await access.recorder();
        const startedAt = Date.now();
        recording = { name: String(name), task: String(task), startedAt, recorder };
        return {
          recording: String(name), now: new Date(startedAt).toISOString(), unix_seconds: Math.floor(startedAt / 1000),
          tools: recorder.tools().map((tool) => ({ tool: exposedName(tool), writes: tool.effect === "write", description: tool.description ?? "", arguments: tool.inputSchema as Json })),
        };
      },
    },
    {
      name: "byrote_record_call", readOnly: false, description: "While recording: call one of the tools byrote_record_start listed.",
      inputSchema: object({ tool: text("Its name in that list"), arguments: { type: "object", description: "Its arguments" } }, ["tool", "arguments"]),
      async run({ tool, arguments: args }) {
        if (!recording) throw new ByroteError("STATE", "nothing is being recorded: call byrote_record_start first");
        const known = recording.recorder.tools().find((item) => exposedName(item) === tool);
        if (!known) throw new ByroteError("NOT_FOUND", `there is no tool ${String(tool)}`);
        return recording.recorder.call(known.name, args ?? {});
      },
    },
    {
      name: "byrote_record_stop", readOnly: false, description: "Finish the recording and keep it. Summarise what you did and the rule behind every value you worked out yourself.",
      inputSchema: object({ summary: text("What was done, and the rules applied") }, ["summary"]),
      async run({ summary }) {
        if (!recording) throw new ByroteError("STATE", "nothing is being recorded");
        const { name, task, startedAt, recorder } = recording;
        recording = null;
        const worked = recorder.calls.filter((call) => call.error === undefined).length;
        if (worked === 0) throw new ByroteError("STATE", "no tool call succeeded, so there is nothing to keep. The recording was discarded.");
        await access.saveTrace(recorder.trace({ name, task, source: "mcp", model: "not reported", startedAt, finalText: String(summary) }));
        return { recorded: name, calls: worked, next: `Call byrote_compile with recording "${name}".` };
      },
    },
    {
      name: "byrote_compile", readOnly: false, description: "Turn a recording into one typed module and check it against the recording. Takes about half a minute. Nothing becomes active.",
      inputSchema: object({ recording: text("The recording's name") }, ["recording"]),
      async run({ recording: name }) {
        const { version, report: result } = await access.compile(String(name));
        return { workflow: version.workflow, version: version.version, status: result.status, checks: checks(result), next: result.status === "passed" ? `Call byrote_verify with workflow "${version.workflow}".` : "It did not pass. Record the task again, more plainly." };
      },
    },
    {
      name: "byrote_verify", readOnly: false, description: "Check the newest version against the recording, then against live data with every write held back.",
      inputSchema: object({ workflow: text("The workflow's name") }, ["workflow"]),
      async run({ workflow }) {
        const { version, report: result, approvalId } = await access.verify(String(workflow));
        return {
          workflow: version.workflow, version: version.version, status: result.status, checks: checks(result),
          ...(approvalId ? { next: `A person reviews and activates it in their own terminal: byrote approve ${version.workflow}. To let agents call it as a tool, they also run: byrote expose ${version.workflow}` } : {}),
        };
      },
    },
  ];

  const entries = async (): Promise<Entry[]> => {
    const workflows = await access.exposed();
    if (workflows.length <= access.maxTools) {
      return [...workflows.map((workflow): Entry => ({
        name: workflow.tool, readOnly: false, description: `${workflow.description}\n\nRuns a tested workflow in one call, without further steps.`,
        inputSchema: { ...workflow.inputSchema, properties: { ...(workflow.inputSchema.properties as object), [KEY]: KEY_SCHEMA } },
        run: ({ [KEY]: key, ...input }) => launch(workflow.name, input, key),
      })), ...fixed];
    }
    const search: Entry = {
      name: "byrote_search_workflows", readOnly: true, description: `Find one of ${workflows.length} tested workflows that do a whole task in one call. Look here before doing a recurring task by hand.`,
      inputSchema: object({ query: text("A few words about the task") }, ["query"]),
      async run({ query }) {
        const words = String(query).toLowerCase().split(/\W+/).filter((word) => word.length > 3);
        const score = (item: Workflow) => words.filter((word) => `${item.name} ${item.description}`.toLowerCase().includes(word)).length;
        const found = workflows.map((item) => ({ item, hits: score(item) })).filter(({ hits }) => hits > 0).sort((a, b) => b.hits - a.hits).slice(0, 5);
        return found.map(({ item }) => ({ workflow: item.name, description: item.description, input: item.inputSchema as Json }));
      },
    };
    const run: Entry = {
      name: "byrote_run_workflow", readOnly: false, description: "Run a workflow that byrote_search_workflows found.",
      inputSchema: object({ workflow: text("Its name"), input: { type: "object", description: "Matches the input schema from the search" }, [KEY]: KEY_SCHEMA }, ["workflow"]),
      async run({ workflow, input, [KEY]: key }) {
        if (!workflows.some((item) => item.name === workflow)) throw new ByroteError("NOT_FOUND", `there is no exposed workflow called ${String(workflow)}`);
        return launch(String(workflow), input ?? {}, key);
      },
    };
    return [search, run, ...fixed];
  };

  return {
    list: async () => (await entries()).map(({ run: _run, ...tool }) => tool),
    async call(name, args) {
      const entry = (await entries()).find((tool) => tool.name === name);
      if (!entry) throw new Error(`unknown tool ${name}`);
      try {
        return redact(await entry.run((args ?? {}) as Record<string, Json>));
      } catch (error) {
        throw new Error(redact(error instanceof ByroteError ? `${error.code}: ${error.message}` : (error as Error).message));
      }
    },
  };
}
