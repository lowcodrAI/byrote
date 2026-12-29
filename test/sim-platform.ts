import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
// @ts-expect-error: plain JavaScript, shared with the conformance suite.
import { check } from "../protocol/conformance/schema.mjs";
import { checkSignature } from "../src/triggers/webhook.js";

const ENVELOPES: Record<string, string> = { "tools.list": "tools-list", "tool.call": "tool-call", "llm.complete": "llm-complete", event: "event" };
import type { Json } from "../src/types.js";

/**
 * A generic agent platform, simulated: each tenant has its own credentials, contacts, sheet and mail. It answers
 * byrote's callbacks the way the protocol says a platform must, and remembers every call it was asked to make.
 */
export interface SimTenant {
  token: string;
  contacts: { name: string; email: string }[];
  rows: Json[];
  mail: Json[];
  /** A user whose connection is gone: their calls answer `auth`. */
  disconnected: Set<string>;
}

export interface SimCall {
  tenant: string;
  tool: string;
  args: Json;
  token: string;
  actor: string | null;
  key: string | null;
  delivery: string;
}

const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export const SIM_TOOLS = [
  { name: "crm.contacts", description: "The tenant's contacts", effect: "read", input_schema: object({}) },
  { name: "sheet.append", description: "Add a row", effect: "write", idempotent: true, input_schema: object({ name: { type: "string" } }) },
  { name: "mail.send", description: "Send an email", effect: "write", input_schema: object({ to: { type: "string" }, text: { type: "string" } }) },
];

export class SimPlatform {
  readonly tenants = new Map<string, SimTenant>();
  readonly calls: SimCall[] = [];
  readonly events: Json[] = [];
  readonly refused: string[] = [];
  readonly completions: Record<string, Json>[] = [];
  /** Envelopes byrote sent that do not match protocol/v1/schemas. A test expects none. */
  readonly violations: string[] = [];
  /** Answers one call before it runs: return a reply to send instead, or a promise that never settles to stall. */
  intercept: (call: SimCall) => Json | Promise<Json | undefined> | undefined = () => undefined;
  /** Answers one model turn instead of the stand-in below, when it returns something. */
  answer: (envelope: Record<string, Json>) => Json | Promise<Json | undefined> | undefined = () => undefined;
  private readonly applied = new Map<string, Json>();
  private server: Server | null = null;

  constructor(public secrets: string[]) {}

  tenant(id: string): SimTenant {
    let found = this.tenants.get(id);
    if (!found) {
      found = { token: `token-of-${id}`, contacts: [{ name: `Ada of ${id}`, email: "ada@example.com" }, { name: `Grace of ${id}`, email: "grace@example.com" }], rows: [], mail: [], disconnected: new Set() };
      this.tenants.set(id, found);
    }
    return found;
  }

  /** The framework-free handler a platform writes: body and headers in, status and body out. */
  async handle(raw: string, headers: Record<string, string | undefined>): Promise<{ status: number; body: Json }> {
    const passed = this.secrets.some((secret) => checkSignature(secret, raw, headers["byrote-signature"]).ok);
    if (!passed) {
      this.refused.push(raw);
      return { status: 401, body: { error: { message: "bad signature" } } };
    }
    const envelope = JSON.parse(raw) as Record<string, Json> & { type: string; tenant: string };
    const shape = ENVELOPES[envelope.type];
    if (shape) this.violations.push(...check(shape, envelope).map((problem: string) => `${envelope.type} ${problem}`));
    if (envelope.type === "tools.list") return { status: 200, body: { tools: SIM_TOOLS as Json } };
    if (envelope.type === "event") {
      this.events.push(envelope);
      return { status: 200, body: { ok: true } };
    }
    if (envelope.type === "llm.complete") {
      this.completions.push(envelope);
      return { status: 200, body: (await this.answer(envelope)) ?? this.complete(envelope) };
    }
    if (envelope.type !== "tool.call") return { status: 400, body: { error: { message: `unknown type ${envelope.type}` } } };
    if (!SIM_TOOLS.some((tool) => tool.name === envelope.tool)) return { status: 200, body: { error: { message: `there is no tool ${String(envelope.tool)}`, code: "not_found" } } };
    const tenant = this.tenant(envelope.tenant);
    const call: SimCall = {
      tenant: envelope.tenant, tool: String(envelope.tool), args: envelope.args ?? {}, token: tenant.token,
      actor: typeof envelope.actor === "string" ? envelope.actor : null,
      key: typeof envelope.idempotency_key === "string" ? envelope.idempotency_key : null, delivery: headers["byrote-delivery"] ?? "",
    };
    this.calls.push(call);
    const instead = await this.intercept(call);
    if (instead !== undefined) return { status: 200, body: instead };
    if (call.actor && tenant.disconnected.has(call.actor)) return { status: 200, body: { error: { message: `${call.actor} must reconnect`, code: "auth" } } };
    // An idempotent write answers a repeated key with what it did the first time.
    if (call.key && this.applied.has(`${call.tenant}:${call.key}`)) return { status: 200, body: { output: this.applied.get(`${call.tenant}:${call.key}`)! } };
    const output = this.run(tenant, call);
    if (call.key && call.tool === "sheet.append") this.applied.set(`${call.tenant}:${call.key}`, output);
    return { status: 200, body: { output } };
  }

  /** A stand-in model: a greeting for llm(), and for agent() one look at the contacts, then done. */
  private complete(envelope: Record<string, Json>): Json {
    const usage = { input_tokens: 120, output_tokens: 30 };
    const messages = envelope.messages as { role: string; content: string }[];
    if (!envelope.tools) return { content: JSON.stringify({ greeting: `Hello ${JSON.parse(messages[0]!.content.match(/\{.*\}/s)?.[0] ?? "{}").name ?? "there"}` }), model: "sim-model", usage, cost_usd: 0.0005 };
    if (!messages.some((message) => message.role === "tool")) {
      return { content: "", tool_calls: [{ id: "call_1", name: "crm.contacts", args: {} }], model: "sim-model", usage, cost_usd: 0.0005 };
    }
    return { content: "There are two contacts.", model: "sim-model", usage, cost_usd: 0.0005 };
  }

  private run(tenant: SimTenant, call: SimCall): Json {
    const args = call.args as Record<string, Json>;
    if (call.tool === "crm.contacts") return { contacts: tenant.contacts };
    if (call.tool === "sheet.append") {
      tenant.rows.push(args);
      return { row: tenant.rows.length };
    }
    tenant.mail.push(args);
    return { sent: true };
  }

  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      void read(req).then(async (raw) => {
        const headers = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
        const { status, body } = await this.handle(raw, headers);
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/byrote`;
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve(null)));
  }
}

async function read(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export const CONTACTS_TO_SHEET = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name });
  return { rows: contacts.length };
}
`;
