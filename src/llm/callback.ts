import { ByroteError } from "../errors.js";
import { postCallback, type Callback } from "../mcp/transport.js";
import type { Json, Usage } from "../types.js";
import { addUsage, ZERO_USAGE, type AgentRequest, type AgentResult, type Completion, type CompletionRequest, type LlmProvider } from "./provider.js";

type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string; is_error?: boolean };
interface ToolCall { id: string; name: string; args: Json }
interface Reply { content?: string; tool_calls?: ToolCall[]; model?: string; usage?: Record<string, number>; cost_usd?: number | null }

/**
 * The platform's own model, through `llm.complete`. byrote keeps the agent loop: the platform only completes one
 * turn at a time, and every tool call the model asks for goes back through the version's permits and journal.
 */
export function callbackProvider(options: { callback: () => Promise<Callback | null>; tenant: string; purpose: "step" | "compile" | "repair" | "agent"; maxTokens?: number }): LlmProvider {
  let last = "platform";
  const turn = async (body: Record<string, Json>, signal?: AbortSignal): Promise<Omit<Reply, "usage"> & { usage: Usage; costUsd: number | null }> => {
    const callback = await options.callback();
    if (!callback) throw new ByroteError("CONFIG", "llm.complete needs a callback: set it with PUT /v1/callback");
    if (signal?.aborted) throw new ByroteError("LLM_ERROR", "cancelled");
    const reply = await postCallback(callback, { type: "llm.complete", tenant: options.tenant, purpose: options.purpose, max_tokens: options.maxTokens ?? 8192, ...body }, 300_000)
      .catch((error: Error) => { throw new ByroteError("LLM_ERROR", `llm.complete: ${error.message}`); });
    const answer = reply.body as (Reply & { error?: { message?: string } }) | null;
    if (reply.status !== 200 || !answer || answer.error) throw new ByroteError("LLM_ERROR", `llm.complete answered ${reply.status}: ${answer?.error?.message ?? "no completion"}`);
    last = answer.model ?? last;
    const usage: Usage = {
      inputTokens: Number(answer.usage?.input_tokens ?? 0), outputTokens: Number(answer.usage?.output_tokens ?? 0),
      cacheReadTokens: Number(answer.usage?.cache_read_tokens ?? 0), cacheWriteTokens: Number(answer.usage?.cache_write_tokens ?? 0),
    };
    // A cost only when the platform reports one: byrote does not know the platform's prices.
    return { ...answer, usage, costUsd: typeof answer.cost_usd === "number" ? answer.cost_usd : null };
  };
  const parse = (text: string, schema: unknown): Json | null => {
    if (!schema) return null;
    try {
      return JSON.parse(text) as Json;
    } catch {
      throw new ByroteError("LLM_OUTPUT_INVALID", "the platform's model did not answer JSON");
    }
  };

  return {
    id: "callback",
    get model() { return last; },
    async complete(request: CompletionRequest): Promise<Completion> {
      const started = Date.now();
      const reply = await turn({
        system: request.system, messages: [{ role: "user", content: request.prompt }] as unknown as Json,
        ...(request.schema ? { output_schema: request.schema as unknown as Json } : {}),
      }, request.signal);
      const text = reply.content ?? "";
      return { text, json: parse(text, request.schema), usage: reply.usage, costUsd: reply.costUsd, durationMs: Date.now() - started, model: last };
    },
    async runAgent(request: AgentRequest): Promise<AgentResult> {
      const started = Date.now();
      const tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: tool.inputSchema as unknown as Json }));
      const messages: Message[] = [{ role: "user", content: request.task }];
      let usage = ZERO_USAGE;
      let cost: number | null = 0;
      for (let round = 1; round <= (request.maxTurns ?? 50); round++) {
        const reply = await turn({
          system: request.system, messages: messages as unknown as Json, tools,
          ...(request.schema ? { output_schema: request.schema as unknown as Json } : {}),
        }, request.signal);
        usage = addUsage(usage, reply.usage);
        cost = cost === null || reply.costUsd === null ? null : cost + reply.costUsd;
        request.onEvent?.({ type: "usage", usage, costUsd: cost });
        if (reply.content) request.onEvent?.({ type: "text", text: reply.content });
        const calls = reply.tool_calls ?? [];
        if (!calls.length) {
          const text = reply.content ?? "";
          return { text, json: parse(text, request.schema), usage, costUsd: cost, durationMs: Date.now() - started, model: last, turns: round };
        }
        messages.push({ role: "assistant", content: reply.content ?? "", tool_calls: calls });
        for (const call of calls) {
          try {
            const output = await request.call(call.name, call.args ?? {});
            messages.push({ role: "tool", tool_call_id: call.id, content: typeof output === "string" ? output : JSON.stringify(output) });
          } catch (error) {
            messages.push({ role: "tool", tool_call_id: call.id, content: (error as Error).message, is_error: true });
          }
        }
      }
      throw new ByroteError("AGENT_ERROR", `the agent did not finish within ${request.maxTurns ?? 50} turns`);
    },
  };
}
