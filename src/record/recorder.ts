import { mapText, newId, redact, signature, toJson } from "../canonical.js";
import type { Config } from "../config.js";
import type { AgentEvent, LlmProvider } from "../llm/provider.js";
import { ZERO_USAGE } from "../llm/provider.js";
import type { ToolTransport } from "../mcp/transport.js";
import { authorize } from "../policy.js";
import type { Json, ToolDef, Trace, TraceCall } from "../types.js";
import { cleanRecording } from "./clean.js";

/** Decides a write the policy wants to ask about while a person is watching the recording. */
export type Confirm = (tool: string, args: Json, reason: string) => Promise<boolean>;

/**
 * Sits between an agent and its tools and writes down what really happened. The same
 * policy applies while recording: "ask" goes to `confirm`, "deny" is refused.
 *
 * What the calls held is kept in memory as it came, and cleaned once, in `trace()`: a secret of one call may be quoted
 * by another, and nothing that goes wrong with a secret may make a call that was made look like one that failed.
 */
export class Recorder {
  private readonly made: TraceCall[] = [];
  private seq = 0;

  constructor(
    private readonly transport: ToolTransport,
    private readonly config: Pick<Config, "policy">,
    private readonly confirm: Confirm,
    private readonly onCall?: (call: TraceCall) => void,
  ) {}

  tools = (): ToolDef[] => this.transport.tools();

  /** The calls so far, for whoever watches: each redacted on its own. `trace()` has them as they are stored. */
  get calls(): TraceCall[] {
    return this.made.map(shown);
  }

  call = async (tool: string, args: Json): Promise<Json> => {
    const effect = this.transport.tools().find((def) => def.name === tool)?.effect ?? "write";
    const context = { policy: this.config.policy, granted: null };
    let decision = authorize({ tool, args, effect }, context);
    if (decision.effect === "ask" && (await this.confirm(tool, args, decision.reason))) {
      // The watcher's yes is an approval of this one call, with these exact arguments.
      decision = authorize({ tool, args, effect }, context, { status: "approved", sig: signature(tool, args) });
    }
    const given = toJson(args);
    const startedAt = Date.now();
    const seq = this.seq++;
    const record = (result: Pick<TraceCall, "output" | "error">) => {
      const call: TraceCall = { seq, tool, effect, args: given, startedAt, durationMs: Date.now() - startedAt, ...result };
      this.made.push(call);
      this.onCall?.(shown(call));
    };
    if (decision.effect !== "allow") {
      const error = `${tool} was not allowed: ${decision.reason}`;
      record({ error });
      throw new Error(error);
    }
    let output: Json;
    try {
      output = await this.transport.invoke(decision.permit, tool, args);
    } catch (error) {
      record({ error: (error as Error).message });
      throw error;
    }
    // A copy: the agent gets the answer itself, and may change it.
    record({ output: mapText(output, (text) => text) });
    return output;
  };

  trace(meta: Pick<Trace, "name" | "task" | "source" | "model" | "startedAt"> & Partial<Pick<Trace, "usage" | "costUsd" | "turns" | "finalText" | "durationMs">>): Trace {
    return cleanRecording({
      id: newId("trc"),
      usage: ZERO_USAGE,
      costUsd: null,
      turns: 0,
      finalText: "",
      durationMs: Date.now() - meta.startedAt,
      ...meta,
      calls: [...this.made].sort((a, b) => a.seq - b.seq),
      tools: this.transport.tools().filter((tool) => this.made.some((call) => call.tool === tool.name)),
    });
  }
}

const shown = ({ args, output, error, ...call }: TraceCall): TraceCall => ({ ...call, ...redact({ args, ...(error === undefined ? { output } : { error }) }) });

export const RECORD_SYSTEM = (now: Date): string =>
  `You are an agent doing a recurring task for your user with the tools provided. The current time is ${now.toISOString()}, which is ${Math.floor(now.getTime() / 1000)} in Unix seconds. Unless the task names a timezone, days start and end at midnight UTC. Work through the task completely, use real tool results for every figure, and finish with a one-paragraph summary.`;

export async function record(options: {
  name: string;
  task: string;
  provider: LlmProvider;
  transport: ToolTransport;
  config: Pick<Config, "policy">;
  confirm: Confirm;
  onEvent?(event: AgentEvent): void;
  onCall?(call: TraceCall): void;
}): Promise<Trace> {
  const recorder = new Recorder(options.transport, options.config, options.confirm, options.onCall);
  const startedAt = Date.now();
  const result = await options.provider.runAgent({
    system: RECORD_SYSTEM(new Date(startedAt)),
    task: options.task,
    tools: options.transport.tools(),
    call: recorder.call,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });
  return recorder.trace({
    name: options.name, task: options.task, source: options.provider.id, model: result.model, startedAt,
    usage: result.usage, costUsd: result.costUsd, turns: result.turns, finalText: result.text, durationMs: result.durationMs,
  });
}
