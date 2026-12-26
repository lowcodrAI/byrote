import { newId, redactor, toJson } from "../canonical.js";
import { ByroteError } from "../errors.js";
import { addUsage, ZERO_USAGE } from "../llm/provider.js";
import { normalizeResult } from "../mcp/transport.js";
import type { Json, ToolDef, Trace, TraceCall, Usage } from "../types.js";

/**
 * Turns a session an agent already had into a recording, without running it again.
 * Only what the file proves is kept: a call without its result, or with a result the
 * agent's client cut short, stops the import instead of being guessed at.
 */
export interface SessionCall {
  /** The name the agent saw, e.g. mcp__payments__list_payouts. */
  name: string;
  args: Json;
  content: { type: string; text?: string }[];
  isError: boolean;
  startedAt: number;
  endedAt: number;
}

export interface Session {
  format: "claude-code";
  model: string;
  task: string;
  startedAt: number;
  durationMs: number;
  usage: Usage;
  turns: number;
  finalText: string;
  calls: SessionCall[];
  /** Tools of the agent's own: shell, files, search. Their effect cannot be replayed. */
  otherTools: string[];
}

interface Line {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    content?: string | Block[];
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
  payload?: unknown;
}

interface Block {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  tool_use_id?: string;
  content?: string | { type: string; text?: string }[];
  is_error?: boolean;
}

/** What clients write in place of a result they did not keep whole. */
const CUT_SHORT = [
  /exceeds maximum allowed tokens/i,
  /output (?:was |has been )?truncated/i,
  /\[\s*(?:\.\.\.\s*)?truncated/i,
  /output too large/i,
  /saved to .*tool-results/i,
];

const refuse = (message: string): never => {
  throw new ByroteError("IMPORT_REFUSED", message);
};

export function readSession(text: string): Session {
  const lines = text.split("\n").filter((line) => line.trim().startsWith("{")).map((line) => {
    try {
      return JSON.parse(line) as Line;
    } catch {
      return refuse("the file has a line that is not JSON. Was it cut off while the session was still running?");
    }
  });
  if (lines.some((line) => line.type === "session_meta" || line.type === "response_item")) {
    refuse("this is a Codex session. Codex calls MCP tools from code it writes, and its session file keeps that code and what it printed, not each call and its result. Record it instead: byrote record <name> \"<task>\" --agent codex");
  }
  const main = lines.filter((line) => (line.type === "user" || line.type === "assistant") && line.message);
  if (main.length === 0) refuse("no Claude Code messages in this file. byrote can import Claude Code sessions (~/.claude/projects/<folder>/<session>.jsonl)");

  const blocks = (line: Line): Block[] => (Array.isArray(line.message?.content) ? line.message.content : []);
  const at = (line: Line): number => (line.timestamp ? Date.parse(line.timestamp) : Number.NaN);

  const sub = main.filter((line) => line.isSidechain && blocks(line).some((block) => block.type === "tool_use"));
  if (sub.length) refuse("a subagent called tools in this session. Import does not follow subagents yet");
  const chain = main.filter((line) => !line.isSidechain);

  const results = new Map<string, { block: Block; at: number }>();
  for (const line of chain) {
    for (const block of blocks(line)) if (block.type === "tool_result" && block.tool_use_id) results.set(block.tool_use_id, { block, at: at(line) });
  }

  const calls: SessionCall[] = [];
  const otherTools = new Set<string>();
  const usage = new Map<string, Usage>();
  let model = "";
  let finalText = "";
  for (const line of chain.filter((item) => item.type === "assistant")) {
    const message = line.message!;
    if (message.model && message.model !== "<synthetic>") model = message.model;
    if (message.id && message.usage) {
      const { input_tokens = 0, output_tokens = 0, cache_read_input_tokens = 0, cache_creation_input_tokens = 0 } = message.usage;
      usage.set(message.id, { inputTokens: input_tokens, outputTokens: output_tokens, cacheReadTokens: cache_read_input_tokens, cacheWriteTokens: cache_creation_input_tokens });
    }
    for (const block of blocks(line)) {
      if (block.type === "text" && block.text?.trim()) finalText = block.text;
      if (block.type !== "tool_use" || !block.name || !block.id) continue;
      if (!block.name.startsWith("mcp__")) {
        otherTools.add(block.name);
        continue;
      }
      const result = results.get(block.id);
      if (!result) refuse(`${block.name} has no result in the file. The session may have stopped during the call`);
      const content = typeof result!.block.content === "string" ? [{ type: "text", text: result!.block.content }] : (result!.block.content ?? []);
      const other = content.find((part) => part.type !== "text");
      if (other) refuse(`${block.name} returned ${other.type} content, which the file does not keep as data`);
      const textOut = content.map((part) => part.text ?? "").join("\n");
      const cut = CUT_SHORT.find((pattern) => pattern.test(textOut));
      if (cut) refuse(`the result of ${block.name} was cut short by the agent's client ("${textOut.match(cut)![0]}"), so the real output is not in the file`);
      calls.push({ name: block.name, args: toJson(block.input ?? {}), content, isError: result!.block.is_error === true, startedAt: at(line), endedAt: result!.at });
    }
  }

  const first = chain.find((line) => line.type === "user" && !line.isMeta && (typeof line.message!.content === "string" || blocks(line).some((block) => block.type === "text")));
  const task = first ? (typeof first.message!.content === "string" ? first.message!.content : blocks(first).filter((block) => block.type === "text").map((block) => block.text).join("\n")) : "";
  const times = chain.map(at).filter((time) => Number.isFinite(time));
  const startedAt = times.length ? Math.min(...times) : Date.now();
  return {
    format: "claude-code", model: model || "unknown", task, startedAt, durationMs: times.length ? Math.max(...times) - startedAt : 0,
    usage: [...usage.values()].reduce(addUsage, ZERO_USAGE), turns: usage.size, finalText, calls, otherTools: [...otherTools],
  };
}

/** Claude Code turns a server or tool name into [A-Za-z0-9_-]. */
const asClaudeCodeNames = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_");

/** Binds the session's calls to the tools byrote is configured with, and builds the trace. */
export function sessionTrace(session: Session, tools: ToolDef[], options: { name: string; task?: string; allowOtherTools?: boolean }): { trace: Trace; dropped: string[] } {
  const bind = (name: string): ToolDef | undefined => tools.find((tool) => name === `mcp__${asClaudeCodeNames(tool.server)}__${asClaudeCodeNames(tool.tool)}`);
  const unknown = [...new Set(session.calls.filter((call) => !bind(call.name)).map((call) => call.name))];
  const dropped = [...session.otherTools, ...unknown];
  if (dropped.length && !options.allowOtherTools) {
    refuse(`the session used tools that byrote cannot replay from this folder's MCP servers: ${dropped.join(", ")}. If the task did not depend on them, run again with --allow-other-tools`);
  }
  const kept = session.calls.filter((call) => bind(call.name));
  if (kept.length === 0) refuse("none of the session's calls go to an MCP server configured in this folder");
  const redact = redactor();
  const calls: TraceCall[] = kept.map((call, seq) => {
    const tool = bind(call.name)!;
    let result: Pick<TraceCall, "output" | "error">;
    try {
      result = { output: normalizeResult({ content: call.content, isError: call.isError }) };
    } catch (error) {
      result = { error: (error as Error).message };
    }
    return {
      seq, tool: tool.name, effect: tool.effect, args: redact.raw(call.args), startedAt: call.startedAt,
      durationMs: Math.max(0, call.endedAt - call.startedAt), ...redact.raw(result),
    };
  });
  const task = options.task ?? session.task;
  const said = redact.raw({ task, finalText: session.finalText });
  if (!task.trim()) refuse("the session has no first message to use as the task. Give one with --task");
  return {
    dropped,
    trace: {
      id: newId("trc"), name: options.name, task: said.task, source: `import:${session.format}`, model: session.model,
      startedAt: session.startedAt, durationMs: session.durationMs, usage: session.usage,
      // The file has tokens but no price. A list-price figure would be an estimate, so none is given.
      costUsd: null, turns: session.turns, finalText: said.finalText, calls: redact.stored(calls),
      tools: tools.filter((tool) => calls.some((call) => call.tool === tool.name)),
    },
  };
}
