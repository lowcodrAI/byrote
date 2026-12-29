/**
 * `byrote/platform`: the platform's side of the v1 protocol, for TypeScript. A client for `byrote server`
 * and one handler for byrote's callbacks. It loads no engine, database or sandbox, only node:crypto.
 */
import { checkSignature } from "../triggers/webhook.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = Record<string, Json | undefined>;

export interface CallContext {
  tenant: string;
  /** The platform's end user the run acts for, when there is one. */
  actor: string | null;
  /** The same on every retry of one delivery: use it to drop repeats. */
  delivery: string;
  runId: string | null;
  step: number | null;
  /**
   * The same for one tenant, run and step, every time. A tool that honours it can be marked idempotent: a later step
   * that makes the same write again, after a try that ended without an answer, then carries the key of that try.
   */
  idempotencyKey: string | null;
}

/** The call had no effect. byrote reports it to the script as a tool failure. */
export class ToolError extends Error {
  constructor(message: string, readonly code?: string, readonly retryAfterS?: number) {
    super(message);
  }
}
/** The user's connection is gone: the run fails with TOOL_AUTH until they reconnect and it is resumed. */
export class AuthRequired extends ToolError {
  constructor(message = "the account must be reconnected") {
    super(message, "auth");
  }
}
/** byrote waits `retryAfterS` and calls again, even for a write. */
export class RateLimited extends ToolError {
  constructor(retryAfterS: number, message = "rate limited") {
    super(message, "rate_limited", retryAfterS);
  }
}

export interface ToolDefinition {
  description?: string;
  inputSchema?: Body;
  outputSchema?: Body;
  /** Missing means write: byrote journals it and asks before retrying one whose outcome is unknown. */
  effect?: "read" | "write";
  idempotent?: boolean;
  run(args: any, ctx: CallContext): unknown;
}

export interface CallbackOptions {
  /** Several while you rotate one. */
  secrets: string | string[];
  tools: Record<string, ToolDefinition>;
  /** Which tool names this tenant or user has connected. Every tool when not set. */
  catalog?(ctx: CallContext): Iterable<string> | Promise<Iterable<string>>;
  onEvent?(event: Body, ctx: CallContext): void | Promise<void>;
  /** One turn on your model, for compile, repair, llm() and agent(). */
  onLlm?(request: Body, ctx: CallContext): Body | Promise<Body>;
}

export type CallbackReply = { status: number; body: Body };

/**
 * Answers every byrote callback. Pass the raw body, as bytes or text, and the request headers. A body
 * parsed and serialised again no longer matches its signature.
 */
export function callbackHandler(options: CallbackOptions): (body: string | Uint8Array, headers: Record<string, string | string[] | undefined> | Headers) => Promise<CallbackReply> {
  const secrets = (Array.isArray(options.secrets) ? options.secrets : [options.secrets]).filter(Boolean);
  return async (raw, headers) => {
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    const header = (name: string) => {
      if (headers instanceof Headers) return headers.get(name) ?? undefined;
      const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
      return Array.isArray(found) ? found[0] : found;
    };
    if (!secrets.length) return { status: 401, body: { error: { message: "no secret configured" } } };
    const checks = secrets.map((secret) => checkSignature(secret, text, header("byrote-signature")));
    if (!checks.some((check) => check.ok)) {
      const reason = checks.find((check) => !check.ok && check.reason !== "signature does not match") ?? checks[0]!;
      return { status: 401, body: { error: { message: reason.ok ? "" : reason.reason } } };
    }
    let envelope: Body;
    try {
      envelope = JSON.parse(text) as Body;
    } catch {
      return { status: 400, body: { error: { message: "the body is not JSON" } } };
    }
    const ctx: CallContext = {
      tenant: String(envelope.tenant ?? ""), actor: typeof envelope.actor === "string" ? envelope.actor : null,
      delivery: header("byrote-delivery") ?? String(envelope.id ?? ""),
      runId: typeof envelope.run_id === "string" ? envelope.run_id : null, step: typeof envelope.step === "number" ? envelope.step : null,
      idempotencyKey: typeof envelope.idempotency_key === "string" ? envelope.idempotency_key : null,
    };
    const allowed = async () => (options.catalog ? new Set(await options.catalog(ctx)) : null);
    switch (envelope.type) {
      case "tools.list": {
        const only = await allowed();
        const tools = Object.entries(options.tools).filter(([name]) => !only || only.has(name)).map(([name, tool]) => ({
          name, description: tool.description ?? "", input_schema: tool.inputSchema ?? { type: "object" },
          ...(tool.outputSchema ? { output_schema: tool.outputSchema } : {}), effect: tool.effect ?? "write", idempotent: tool.idempotent ?? false,
        }));
        return { status: 200, body: { tools: tools as Json } };
      }
      case "tool.call": {
        const name = String(envelope.tool ?? "");
        const tool = Object.hasOwn(options.tools, name) ? options.tools[name] : undefined;
        const only = await allowed();
        if (!tool || (only && !only.has(name))) return { status: 200, body: { error: { message: `there is no tool ${name}`, code: "not_found" } } };
        try {
          return { status: 200, body: { output: ((await tool.run(envelope.args ?? {}, ctx)) ?? null) as Json } };
        } catch (error) {
          // Anything else escapes: its outcome is unknown, and byrote asks a person rather than guess.
          if (!(error instanceof ToolError)) throw error;
          return { status: 200, body: { error: { message: error.message, ...(error.code ? { code: error.code } : {}), ...(error.retryAfterS !== undefined ? { retry_after_s: error.retryAfterS } : {}) } } };
        }
      }
      case "event":
        await options.onEvent?.(envelope, ctx);
        return { status: 200, body: { ok: true } };
      case "llm.complete":
        if (!options.onLlm) return { status: 404, body: { error: { message: "this platform does not offer llm.complete" } } };
        return { status: 200, body: await options.onLlm(envelope, ctx) };
      default:
        return { status: 400, body: { error: { message: `unknown callback type ${JSON.stringify(envelope.type)}` } } };
    }
  };
}

/** An error answer from byrote server: `code` is stable, `status` is the HTTP status. */
export class ByroteServerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ByroteClient {
  constructor(readonly baseUrl: string, private readonly apiKey: string) {}

  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method, headers: { authorization: `Bearer ${this.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) throw new ByroteServerError(response.status, data?.code ?? "HTTP", data?.detail ?? `${method} ${path}: ${response.status}`);
    return data as T;
  }

  health(): Promise<{ ok: boolean; version: string; protocol: number }> {
    return this.request("GET", "/v1/health");
  }

  setCallback(url: string, secrets: string[]): Promise<void> {
    return this.request("PUT", "/v1/callback", { url, secrets });
  }

  tenant(id: string): TenantClient {
    return new TenantClient(this, id);
  }
}

export class TenantClient {
  constructor(private readonly client: ByroteClient, readonly id: string) {}

  private call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    return this.client.request<T>(method, `/v1/tenants/${encodeURIComponent(this.id)}${path}`, body);
  }

  config() { return this.call("GET", "/config"); }
  setConfig(config: Body) { return this.call("PUT", "/config", config); }
  erase() { return this.call("DELETE", ""); }

  /** Record your own agent doing the task once. Each call is checked against the tenant's catalog. */
  async record<T>(name: string, options: { task?: string; actor?: string }, work: (call: (tool: string, args: Body, run: (args: Body) => unknown) => Promise<any>) => Promise<T>): Promise<{ traceId: string; result: T }> {
    const { id } = await this.call<{ id: string }>("POST", "/recordings", { name, ...options });
    const result = await work(async (tool, args, run) => {
      const started = Date.now();
      try {
        const output = await run(args);
        await this.call("POST", `/recordings/${id}/calls`, { tool, args, output: output ?? null, duration_ms: Date.now() - started });
        return output;
      } catch (error) {
        await this.call("POST", `/recordings/${id}/calls`, { tool, args, error: (error as Error).message, duration_ms: Date.now() - started });
        throw error;
      }
    });
    const stopped = await this.call<{ trace_id: string }>("POST", `/recordings/${id}/stop`, {});
    return { traceId: stopped.trace_id, result };
  }

  /** Compiles from the workflow's recordings and the ones named here. They join it once the version passes. */
  async compile(workflow: string, traceIds: string | string[], options: { only?: boolean } = {}): Promise<string> {
    const body = { trace_ids: Array.isArray(traceIds) ? traceIds : [traceIds], ...(options.only ? { only: true } : {}) };
    return (await this.call<{ job_id: string }>("POST", `/workflows/${workflow}/compile`, body)).job_id;
  }

  /**
   * Code-first: the tenant's model writes the module and runs it, reads live and writes held. Returns a job whose
   * result is the draft: its module, the writes it would make, and what it read. Nothing is written yet.
   */
  async codeFirst(name: string, task: string, options: { maxTries?: number } = {}): Promise<string> {
    return (await this.call<{ job_id: string }>("POST", "/code-first", { name, task, ...(options.maxTries ? { max_tries: options.maxTries } : {}) })).job_id;
  }

  draft(id: string) { return this.call("GET", `/code-first/${id}`); }

  /** A person confirmed the draft's writes: they go out once, then the module is verified. Returns the job; needs the approver key if the server has one. */
  async sendDraft(id: string, by: string): Promise<string> {
    return (await this.call<{ job_id: string }>("POST", `/code-first/${id}/send`, { by })).job_id;
  }

  refuseDraft(id: string, by?: string) { return this.call("POST", `/code-first/${id}/refuse`, by ? { by } : {}); }

  recordings(workflow: string) {
    return this.call<{ items: { id: string; started_at: number; calls: number; writes: number; run_id: string | null; completed_by: "agent" | null }[] }>("GET", `/workflows/${workflow}/recordings`);
  }

  job(id: string) { return this.call("GET", `/jobs/${id}`); }

  async waitJob(id: string, timeoutMs = 600_000): Promise<any> {
    let waiting = false;
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(500)) {
      const job = await this.job(id);
      if (job.status !== "running") return job;
      waiting = job.waiting === true;
    }
    throw new ByroteServerError(0, "TIMEOUT", `job ${id} is still ${waiting ? "waiting for a slot" : "running"}`);
  }

  approvals(status?: "pending" | "approved" | "rejected") { return this.call("GET", `/approvals${status ? `?status=${status}` : ""}`).then((page) => page.items); }
  approval(id: string) { return this.call("GET", `/approvals/${id}`); }
  decide(id: string, decision: { approved: boolean; by: string; note?: string }) { return this.call("POST", `/approvals/${id}/decide`, decision); }

  startRun(workflow: string, options: { input?: unknown; dedupeKey?: string; actor?: string } = {}) {
    return this.call("POST", `/workflows/${workflow}/runs`, { input: options.input ?? {}, ...(options.dedupeKey ? { dedupe_key: options.dedupeKey } : {}), ...(options.actor ? { actor: options.actor } : {}) });
  }
  run(id: string) { return this.call("GET", `/runs/${id}`); }
  runs(filter: { workflow?: string; status?: string; limit?: number } = {}) {
    const query = new URLSearchParams(Object.entries(filter).map(([key, value]): [string, string] => [key, String(value)]));
    return this.call("GET", `/runs?${query}`).then((page) => page.items);
  }
  resume(id: string) { return this.call("POST", `/runs/${id}/resume`); }

  schedule(workflow: string, cron: string, timezone = "UTC") { return this.call("PUT", `/workflows/${workflow}/trigger`, { type: "cron", schedule: cron, timezone }); }
  clearTrigger(workflow: string) { return this.call("DELETE", `/workflows/${workflow}/trigger`); }
}
