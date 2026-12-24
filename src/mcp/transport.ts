import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { pipeline, Readable, Transform } from "node:stream";
import { isPrivate } from "./address.js";
import { Client, ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode, StreamableHTTPClientTransport, type Tool } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { newId, toJson } from "../canonical.js";
import { sign } from "../triggers/webhook.js";
import type { Config, McpServerConfig } from "../config.js";
import { ByroteError } from "../errors.js";
import { globMatch, redeem, type Permit } from "../policy.js";
import { SCHEMA_LIMITS, schemaProblem, unchecked, validate, type SchemaLimits } from "../schema.js";
import type { Effect, Json, JsonSchema, ToolDef } from "../types.js";
import { VERSION } from "../version.js";

/**
 * The tool said no, so a script may handle it. `code` comes from the platform: "auth" ends the run with TOOL_AUTH, so
 * the user can reconnect and resume. `notMade` is for a source whose contract says that a failed call had no effect.
 * MCP has no such rule: a tool can make its write and then fail, so the same write is not made again without asking.
 */
export class ToolFailure extends Error {
  constructor(message: string, readonly code?: string, readonly notMade = false) {
    super(message);
  }
}

/**
 * The tool answered with a question for a person instead of a result. byrote declares that it cannot answer one, and
 * nothing in the protocol says that the tool did nothing before it asked: for a write, the outcome is unknown.
 */
export class ToolAsks extends Error {
  constructor(tool: string) {
    super(`${tool} asked for more input, which byrote cannot give`);
  }
}

/** The tool ran, and its own server then refused what it returned. For a write that is not a "no": it may well be made. */
export class AnswerRefused extends Error {
  constructor(reason: string) {
    super(`the server refused its own tool's answer (${reason})`);
  }
}

/** Where a call comes from, for a tool source that wants to know: the platform callback does. */
export interface CallContext {
  runId: string;
  step: number;
  actor: string | null;
}

/**
 * The only object in the codebase that can reach a tool server. `invoke` demands a permit,
 * and only `authorize` mints permits: there is no second door.
 */
export interface ToolTransport {
  tools(): ToolDef[];
  /** Has to settle: give each call a timeout. An agent step waits for its writes, and a call that never ends holds the run. */
  invoke(permit: Permit, tool: string, args: Json, options?: { idempotencyKey?: string; timeoutMs?: number; context?: CallContext }): Promise<Json>;
  close(): Promise<void>;
}

/** Redeems the permit, then runs `send`. Every transport, in-process or remote, is built with this. */
export function guarded(
  tools: ToolDef[],
  send: (tool: ToolDef, args: Json, key?: string, timeoutMs?: number, context?: CallContext) => Promise<Json>,
  close: () => Promise<void> = async () => {},
): ToolTransport {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    tools: () => tools,
    async invoke(permit, name, args, options = {}) {
      if (!redeem(permit, name, args)) {
        throw new ByroteError("POLICY_DENIED", `${name} was called without a valid permit`);
      }
      const tool = byName.get(name);
      if (!tool) throw new ByroteError("TOOL_UNAVAILABLE", `${name} is not offered by any connected server`);
      return send(tool, args, options.idempotencyKey, options.timeoutMs, options.context);
    },
    close,
  };
}

export async function connectServers(config: Pick<Config, "mcpServers" | "effects" | "idempotent" | "root">): Promise<ToolTransport> {
  const clients = new Map<string, Client>();
  const tools: ToolDef[] = [];
  const closeAll = async () => {
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
  };
  try {
    await Promise.all(
      Object.entries(config.mcpServers).map(async ([server, spec]) => {
        const client = await connect(server, spec, config.root);
        clients.set(server, client);
        let cursor: string | undefined;
        let pages = 0;
        do {
          // A server that always has one more page would be listed until the memory ran out.
          if (++pages > MAX_TOOL_PAGES) throw new Error(`${server} lists more than ${MAX_TOOL_PAGES} pages of tools`);
          // Not listTools(): that one walks the pages itself, and keeps the answer for as long as the server says.
          const page = await client.request({ method: "tools/list", params: cursor ? { cursor } : {} });
          for (const tool of page.tools) {
            const name = `${server}.${tool.name}`;
            const problem = toolSchemaProblem(name, tool.inputSchema, tool.outputSchema);
            if (problem) throw new Error(problem);
            tools.push({
              name,
              server,
              tool: tool.name,
              ...(tool.description ? { description: tool.description } : {}),
              inputSchema: tool.inputSchema as JsonSchema,
              ...(tool.outputSchema ? { outputSchema: tool.outputSchema as JsonSchema } : {}),
              effect: effectOf(name, tool.annotations?.readOnlyHint, config.effects),
              idempotent: tool.annotations?.idempotentHint === true || config.idempotent.some((glob) => globMatch(glob, name)),
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
      }),
    );
  } catch (error) {
    await closeAll();
    throw new ByroteError("TOOL_UNAVAILABLE", `could not connect to the MCP servers: ${(error as Error).message}`);
  }
  tools.sort((a, b) => (a.name < b.name ? -1 : 1));

  return guarded(
    tools,
    async (tool, args, key, timeoutMs = 60_000) => {
      const request = {
        name: tool.tool,
        arguments: (args ?? {}) as Record<string, unknown>,
        ...(key ? { _meta: { "byrote/idempotencyKey": key } } : {}),
      };
      // The definition listed when we connected, without its output schema. With it the client sends this call once:
      // without it, a server that answers "header mismatch" has its tools listed again and the call sent again, which
      // no journal would know. And it checks no output, see `outputProblem`.
      const toolDefinition = { name: tool.tool, inputSchema: tool.inputSchema } as Tool;
      const client = clients.get(tool.server)!;
      let result: RawResult;
      let output: Json;
      try {
        result = (await client.callTool(request, { timeout: timeoutMs, toolDefinition })) as RawResult;
        output = normalizeResult(result);
      } catch (error) {
        throw outcomeOf(tool, error, client.getProtocolEra() === "modern");
      }
      const problem = tool.effect === "read" ? outputProblem(tool, result) : null;
      if (problem) throw new ToolFailure(problem);
      return output;
    },
    closeAll,
  );
}

const MAX_TOOL_PAGES = 100;

/**
 * What a listed tool's schema may weigh: about half a megabyte, where an answer may weigh 32 MB. A tool's schemas
 * are its server's. They are typed for the model, hashed and kept with every version, so a heavier or a deeper one
 * is refused when the tool is listed, by name. One within this that is still too intricate to check is listed, for
 * the sake of the tools next to it, and a call to it says why it is refused.
 */
const TOOL_SCHEMA_LIMITS: SchemaLimits = { ...SCHEMA_LIMITS, entries: 50_000, patterns: Infinity, alternatives: Infinity };

/** What a server answers to a call it refused before it ran anything. */
const REFUSED = new Set<number>([ProtocolErrorCode.InvalidParams, ProtocolErrorCode.MethodNotFound]);
/**
 * The same, from revision 2026-07-28 on: -32020 is a header mismatch, which the SDK has no name for. Before that
 * revision these were numbers each server gave a meaning of its own, and "it broke halfway" is one of them.
 */
const REFUSED_MODERN = new Set<number>([ProtocolErrorCode.UnsupportedProtocolVersion, -32020]);

/**
 * What the servers of the official SDKs say after the tool ran: they check what it returned, or cannot pass on its
 * question, and report that as they report any failure. The words are all there is to tell it by: these are the ones of
 * the TypeScript SDK since 1.12 and of the Python SDK's low-level server. Python's FastMCP uses one sentence for this
 * and for a tool that crashed, so it is believed, like a server that says something of its own. A tool that happens to
 * say this costs a person one question.
 */
const ANSWER_REFUSED = /^(?:MCP error -?\d+: )*(?:Output validation error|Invalid tools\/call result|Invalid structured content for tool |Tool .+ has an output schema but no structured content|Unexpected return type from tool)/;
const QUESTION_REFUSED = /^(?:MCP error -?\d+: )*(?:Cannot request input '|Client does not support )/;

/** What a failed call says about the outside world: that nothing happened, or that nobody knows. */
function outcomeOf(tool: ToolDef, error: unknown, modern: boolean): Error {
  const code = error instanceof ProtocolError ? error.code : null;
  if (error instanceof ToolFailure || (code !== null && (REFUSED.has(code) || (modern && REFUSED_MODERN.has(code))))) {
    const { message } = error as Error;
    if (tool.effect === "write" && QUESTION_REFUSED.test(message)) return new ToolAsks(tool.name);
    if (tool.effect === "write" && ANSWER_REFUSED.test(message)) return new AnswerRefused(message);
    return error instanceof ToolFailure ? error : new ToolFailure(message);
  }
  const asks = code !== null
    ? (modern && code === ProtocolErrorCode.MissingRequiredClientCapability) || code === ProtocolErrorCode.UrlElicitationRequired
    : error instanceof SdkError && error.code === SdkErrorCode.UnsupportedResultType && (error.data as { resultType?: string } | undefined)?.resultType === "input_required";
  // A read that asks has changed nothing, and asks again however often it is made.
  if (asks) return tool.effect === "read" ? new ToolFailure(new ToolAsks(tool.name).message) : new ToolAsks(tool.name);
  // Timeouts, dropped connections, answers too large to take: the call left, and what became of it is unknown. A
  // ByroteError says that byrote refused something before it was sent, so one from inside the exchange must not pass as is.
  return error instanceof ByroteError ? new Error(error.message) : (error as Error);
}

/**
 * The client can check a structured output itself, and reports a mismatch with the same error as a server that refused
 * the arguments: a write that had been made was taken for one that had not. So the check is here, after the answer is
 * in, for reads only, and held to the limits of every other schema. A write that answered was made, whatever its answer
 * looks like. An output that could not be checked passes: the engine checks what a read returns against the schema its
 * version pinned, and says so there.
 */
function outputProblem(tool: ToolDef, result: RawResult): string | null {
  if (!tool.outputSchema) return null;
  if (result.structuredContent === undefined) return `Tool ${tool.tool} has an output schema but did not return structured content`;
  // On a copy: a check fills in defaults, and what the tool returned is not ours to add to.
  const invalid = validate(tool.outputSchema, structuredClone(result.structuredContent) as Json);
  return invalid === null || unchecked(invalid) ? null : `Structured content does not match the tool's output schema: ${invalid}`;
}

function toolSchemaProblem(name: string, input: unknown, output: unknown): string | null {
  for (const [kind, schema] of [["input", input], ["output", output]] as const) {
    const problem = schema == null ? null : schemaProblem(schema, TOOL_SCHEMA_LIMITS);
    if (problem) return `the ${kind} schema of ${name} ${problem}`;
  }
  return null;
}
/**
 * The most one answer from a server may weigh, over stdio or from a tenant's URL. Twice what a sandbox message may
 * carry, because MCP sends a tool's JSON inside a JSON string; anything larger could not reach the workflow anyway.
 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * fetch over node:http(s), whose lookup refuses private addresses. The check runs when the socket connects, on the
 * address it connects to, so a name that resolved to a public address when the config was saved cannot rebind later.
 */
export const publicFetch = addressGuardedFetch(isPrivate);
/** For a tenant's server when the operator allows private addresses: no address refused, error bodies still dropped. */
const anyAddressFetch = addressGuardedFetch(() => false);

/** `refuse` decides which addresses may not be reached; tests pass their own, and their own size limit. */
export function addressGuardedFetch(refuse: (address: string) => boolean, maxBytes = MAX_RESPONSE_BYTES) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  const lookup: LookupFunction = (hostname, options, done) => {
    dnsLookup(hostname, { ...options, all: true }, (error, found) => {
      if (error) return done(error, "", 4);
      const addresses = found as LookupAddress[];
      const refused = addresses.find((entry) => refuse(entry.address));
      if (refused || !addresses.length) return done(Object.assign(new Error(`${hostname} resolves to ${refused?.address ?? "nothing"}, a private address`), { code: "EPRIVATE" }), "", 4);
      if ((options as { all?: boolean }).all) return (done as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
      done(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) && refuse(url.hostname.replace(/^\[|\]$/g, ""))) {
    throw new ByroteError("TOOL_UNAVAILABLE", `${url.hostname} is a private address`);
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  const body = init?.body == null ? null : typeof init.body === "string" ? init.body : Buffer.from(await new Response(init.body).arrayBuffer());
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: init?.method ?? (input instanceof Request ? input.method : "GET"), headers: Object.fromEntries(headers), lookup,
    }, (response) => {
      const out = new Headers();
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) out.set(key, Array.isArray(value) ? value.join(", ") : value);
      const status = response.statusCode ?? 502;
      // An error body from a tenant's server ends up in error text the tenant reads; it is not passed on,
      // so the guard cannot be turned into a way to read what a server answers. The status is kept.
      if (status >= 400) {
        response.resume();
        return resolve(new Response(null, { status, headers: out }));
      }
      if (status === 204 || status === 304) return resolve(new Response(null, { status, headers: out }));
      // The server is the tenant's and so is the length of its answer. Whoever reads the body buffers all of it,
      // on the heap every tenant shares, so the stream ends with an error at the limit.
      let seen = 0;
      const counted = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          seen += chunk.length;
          if (seen > maxBytes) done(new ByroteError("TOO_LARGE", `${url.hostname} answered with more than ${maxBytes} bytes`));
          else done(null, chunk);
        },
      });
      // pipeline, not pipe: when either end stops, the socket is closed and the server stops being read.
      const body = pipeline(response, counted, (error) => void (error && request.destroy()));
      resolve(new Response(Readable.toWeb(body) as ReadableStream, { status, headers: out }));
    });
    request.on("error", reject);
    init?.signal?.addEventListener("abort", () => request.destroy(new Error("aborted")), { once: true });
    if (body !== null) request.write(body);
    request.end();
  });
  };
}

/** An explicit override wins; a server's own read-only hint is next; silence means write. */
export function effectOf(name: string, readOnlyHint: boolean | undefined, overrides: Record<string, Effect>): Effect {
  const override = Object.entries(overrides).find(([glob]) => globMatch(glob, name));
  return override ? override[1] : readOnlyHint === true ? "read" : "write";
}

/** The first revision in which every request stands alone, with no handshake before it. */
const MODERN = "2026-07-28";
/** How long a server over stdio may take to say which protocol it speaks. Some older ones ignore the question for ever. */
const PROBE_MS = 3_000;

/**
 * Connects in the protocol the server speaks: it is asked with `server/discover`, which came with revision
 * 2026-07-28, and a server that does not know the question gets the `initialize` handshake of the revisions before it.
 */
async function connect(server: string, spec: McpServerConfig, root: string): Promise<Client> {
  const local = !spec.url;
  const open = async (mode: "auto" | "legacy" | { pin: string }) => {
    // No capabilities: byrote runs with nobody to ask, so a server is told that it cannot ask.
    const client = new Client({ name: "byrote", version: VERSION }, { versionNegotiation: { mode, ...(local && mode === "auto" ? { probe: { timeoutMs: PROBE_MS } } : {}) }, inputRequired: { autoFulfill: false } });
    await client.connect(openTransport(server, spec, root));
    return client;
  };
  try {
    return await open("auto");
  } catch (error) {
    // Some older servers exit on any message before `initialize`. The question cost that process: start another one.
    // One that took longer than PROBE_MS to read it exits during the handshake, which is a closed connection.
    if (local && error instanceof SdkError && (error.code === SdkErrorCode.EraNegotiationFailed || error.code === SdkErrorCode.ConnectionClosed)) return open("legacy");
    // A server that took longer than that to start was taken for an old one, and refused the handshake.
    if (local && error instanceof ProtocolError) return open({ pin: MODERN });
    throw error;
  }
}

/**
 * The SDK asks a server over stdio which protocol it speaks by starting a second copy of it. A copy costs its start,
 * holds the same credentials and may hold the same lock. It asks a subclass in place, in the one process there is.
 */
class OneProcess extends StdioClientTransport {}

function openTransport(server: string, spec: McpServerConfig, root: string) {
  if (spec.url) {
    return new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: spec.headers ?? {} }, ...(spec.publicOnly ? { fetch: publicFetch } : spec.tenant ? { fetch: anyAddressFetch } : {}) });
  }
  if (!spec.command) throw new ByroteError("CONFIG", `MCP server "${server}" needs a command or a url`);
  return new OneProcess({
    command: spec.command,
    args: spec.args ?? [],
    cwd: spec.cwd ?? root,
    stderr: "ignore",
    maxBufferSize: MAX_RESPONSE_BYTES,
    ...(spec.env ? { env: spec.env } : {}),
  });
}

interface RawResult {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Structured content if the server sends it, else parsed JSON text, else plain text. */
export function normalizeResult(result: RawResult): Json {
  const text = (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
  if (result.isError) throw new ToolFailure(text || "tool reported an error");
  if (result.structuredContent !== undefined) return toJson(result.structuredContent);
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text) as Json;
    } catch {
      return text;
    }
  }
  return text;
}

// ── the platform callback ───────────────────────────────────────────────────

/** Where byrote calls the platform back. Requests are signed with the first secret. */
export interface Callback {
  url: string;
  secrets: string[];
}

export type CallbackReply = { status: number; body: Json };

/** One signed POST of one envelope. Used for tool calls here, and for events and models elsewhere. */
export async function postCallback(callback: Callback, envelope: { type: string; tenant: string } & Record<string, Json>, timeoutMs = 60_000): Promise<CallbackReply> {
  const id = typeof envelope.id === "string" ? envelope.id : newId("cb");
  const body = JSON.stringify({ ...envelope, id });
  const response = await fetch(callback.url, {
    method: "POST",
    headers: { "content-type": "application/json", "byrote-signature": sign(callback.secrets[0] ?? "", body), "byrote-delivery": id, "byrote-protocol": "1" },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed: Json = null;
  try {
    parsed = text ? (JSON.parse(text) as Json) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

const RATE_LIMIT_TRIES = 5;

/**
 * The platform's own tools, reached through its callback. The platform runs each call with the tenant's or the
 * user's credentials, so byrote never holds them. Built with `guarded()`: no permit, no call.
 */
export async function callbackTools(options: { callback: Callback; tenant: string; actor?: string | null; effects?: Record<string, Effect>; idempotent?: string[] }): Promise<ToolTransport> {
  const listed = await postCallback(options.callback, { type: "tools.list", tenant: options.tenant, ...(options.actor ? { actor: options.actor } : {}) }, 30_000).catch((error: Error) => {
    throw new ByroteError("TOOL_UNAVAILABLE", `the platform did not answer tools.list: ${error.message}`);
  });
  const catalog = (listed.body as { tools?: unknown } | null)?.tools;
  if (listed.status !== 200 || !Array.isArray(catalog)) {
    throw new ByroteError("TOOL_UNAVAILABLE", `the platform answered tools.list with ${listed.status}, not a tool list`);
  }
  const tools: ToolDef[] = (catalog as Record<string, unknown>[]).map((item) => {
    const name = String(item.name ?? "");
    const dot = name.indexOf(".");
    if (dot < 1 || dot === name.length - 1) throw new ByroteError("CONFIG", `the platform's tool "${name}" is not named namespace.tool`);
    const problem = toolSchemaProblem(name, item.input_schema, item.output_schema);
    if (problem) throw new ByroteError("CONFIG", `the platform lists a tool that cannot be used: ${problem}`);
    const declared = item.effect === "read" ? "read" : item.effect === "write" ? "write" : undefined;
    const override = Object.entries(options.effects ?? {}).find(([glob]) => globMatch(glob, name));
    return {
      name, server: name.slice(0, dot), tool: name.slice(dot + 1),
      ...(typeof item.description === "string" ? { description: item.description } : {}),
      inputSchema: (item.input_schema ?? { type: "object" }) as JsonSchema,
      ...(item.output_schema ? { outputSchema: item.output_schema as JsonSchema } : {}),
      effect: override ? override[1] : declared ?? "write",
      idempotent: item.idempotent === true || (options.idempotent ?? []).some((glob) => globMatch(glob, name)),
    };
  }).sort((a, b) => (a.name < b.name ? -1 : 1));

  return guarded(tools, async (tool, args, key, timeoutMs = 60_000, context) => {
    const envelope = {
      type: "tool.call", tenant: options.tenant, tool: tool.name, args, effect: tool.effect,
      ...(key ? { idempotency_key: key } : {}),
      ...(context ? { run_id: context.runId, step: context.step, actor: context.actor } : options.actor ? { actor: options.actor } : {}),
    };
    for (let tries = 1; ; tries++) {
      // A delivery id per call, kept across rate-limit retries, so the platform can tell a repeat.
      const reply = await postCallback(options.callback, { ...envelope, id: key ? `tc_${key.slice(0, 32)}` : newId("tc") }, timeoutMs);
      const body = reply.body as { output?: Json; error?: { message?: string; code?: string; retry_after_s?: number } } | null;
      if (reply.status === 200 && body && "output" in body) return body.output ?? null;
      if (reply.status === 200 && body?.error) {
        // The contract: an error reply means the call had no effect, so waiting and calling again is safe.
        if (body.error.code === "rate_limited" && tries < RATE_LIMIT_TRIES) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(body.error!.retry_after_s ?? 1, 0), 300) * 1000));
          continue;
        }
        throw new ToolFailure(body.error.message ?? "the platform reported an error", body.error.code, true);
      }
      // Anything else leaves the outcome unknown: the runtime treats it like a dropped connection.
      throw new Error(`the platform answered tool.call with ${reply.status}`);
    }
  });
}

/** Several tool sources as one. Each call goes to the source that offers the tool, which redeems the permit. */
export function combine(sources: ToolTransport[]): ToolTransport {
  const owner = new Map<string, ToolTransport>();
  for (const source of sources) for (const tool of source.tools()) {
    if (owner.has(tool.name)) throw new ByroteError("CONFIG", `two tool sources both offer ${tool.name}`);
    owner.set(tool.name, source);
  }
  const tools = sources.flatMap((source) => source.tools()).sort((a, b) => (a.name < b.name ? -1 : 1));
  return {
    tools: () => tools,
    async invoke(permit, name, args, options) {
      const source = owner.get(name);
      if (!source) throw new ByroteError("TOOL_UNAVAILABLE", `${name} is not offered by any connected source`);
      return source.invoke(permit, name, args, options);
    },
    async close() {
      await Promise.allSettled(sources.map((source) => source.close()));
    },
  };
}
