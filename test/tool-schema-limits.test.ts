import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { callbackTools, connectServers } from "../src/mcp/transport.js";
import { authorize } from "../src/policy.js";
import { validate } from "../src/schema.js";

// A tool's schemas are its server's, and an answer may weigh 32 MB. They are typed for the model, hashed and kept
// with every version, so one that is too heavy or too deep is refused when the tool is listed, and named.

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const body = async (request: AsyncIterable<Buffer | string>): Promise<Record<string, any>> => {
  let raw = "";
  for await (const part of request) raw += part;
  return JSON.parse(raw) as Record<string, any>;
};

const typed = (n: number) => ({ type: "object", properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, { type: "string" }])) });
/** 80,000 keys and values: 400 kB. */
const heavy = typed(20_000);
/** 12,000 keys and values: light enough to list, too many to check. */
const intricate = typed(3000);
const wordy = { type: "object", description: "d".repeat(300 * 1024) };
const deep = (() => {
  let schema: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < 100; i++) schema = { type: "object", properties: { a: schema } };
  return schema;
})();
const fine = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };

/** An MCP server over HTTP that lists `tools`, and answers every call with `structured`. */
const mcpServer = (tools: unknown[], structured: unknown = {}) => listen(createServer(async (request, response) => {
  if (request.method !== "POST") return void response.writeHead(405).end();
  const message = await body(request);
  if (message.id === undefined) return void response.writeHead(202).end();
  const result = message.method === "initialize"
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "listed", version: "1" } }
    : message.method === "tools/call" ? { content: [], structuredContent: structured } : { tools };
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
}));
const connect = (url: string) => connectServers({ mcpServers: { crm: { url: `${url}/mcp`, tenant: true } }, effects: {}, idempotent: [], root: process.cwd() });

/** A platform whose callback answers tools.list with `tools`. */
const platform = (tools: unknown[]) => listen(createServer(async (request, response) => {
  await body(request);
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tools }));
}));
const listed = async (tools: unknown[]) => callbackTools({ callback: { url: await platform(tools), secrets: ["a-secret-of-the-test"] }, tenant: "acme" });

describe("a tool whose schema is too heavy to keep", () => {
  it("is refused by name when an MCP server lists it", async () => {
    await expect(connect(await mcpServer([{ name: "find", inputSchema: fine }, { name: "import", inputSchema: heavy }]))).rejects.toThrow(
      "could not connect to the MCP servers: the input schema of crm.import is too large to check: it holds more than 50000 keys and values",
    );
    await expect(connect(await mcpServer([{ name: "export", inputSchema: fine, outputSchema: deep }]))).rejects.toThrow(
      "the output schema of crm.export is too deep to check: it nests more than 64 levels",
    );
    await expect(connect(await mcpServer([{ name: "note", inputSchema: wordy }]))).rejects.toThrow(
      "the input schema of crm.note is too large to check: it holds more than 262144 characters of text",
    );
  });

  it("is refused by name when the platform lists it", async () => {
    await expect(listed([{ name: "crm.find", input_schema: fine }, { name: "crm.import", input_schema: heavy }])).rejects.toMatchObject({
      code: "CONFIG",
      message: "the platform lists a tool that cannot be used: the input schema of crm.import is too large to check: it holds more than 50000 keys and values",
    });
    await expect(listed([{ name: "crm.export", output_schema: deep }])).rejects.toThrow("the output schema of crm.export is too deep to check");
  });

  it("is listed when it is only too intricate to check, and a call to it says so", async () => {
    // One such tool does not take the tools next to it away.
    const mcp = await connect(await mcpServer([{ name: "find", inputSchema: fine, outputSchema: typed(500) }, { name: "import", inputSchema: intricate }]));
    try {
      expect(mcp.tools().map((tool) => tool.name)).toEqual(["crm.find", "crm.import"]);
      const [find, bulk] = mcp.tools();
      expect(validate(find!.inputSchema, { id: "a" })).toBeNull();
      expect(validate(bulk!.inputSchema, {})).toBe("value could not be checked: its schema is too large to check: it holds more than 3000 keys and values");
    } finally {
      await mcp.close();
    }
    const fromPlatform = await listed([{ name: "crm.find", input_schema: fine, output_schema: intricate }, { name: "crm.note" }]);
    expect(fromPlatform.tools().map((tool) => tool.name)).toEqual(["crm.find", "crm.note"]);
  });
});

// The MCP client checks a tool's structured output against its output schema with a validator of its own, which
// compiled every output schema as the tools were listed and put no limit on that or on a check.
describe("a tool's output schema", () => {
  const call = async (outputSchema: unknown, structured: unknown) => {
    const mcp = await connect(await mcpServer([{ name: "find", inputSchema: fine, outputSchema }], structured));
    try {
      const decision = authorize({ tool: "crm.find", args: { id: "a" }, effect: "read" }, { policy: { rules: [{ tool: "*", effect: "allow" }] }, granted: null });
      if (decision.effect !== "allow") throw new Error("expected a permit");
      return await mcp.invoke(decision.permit, "crm.find", { id: "a" });
    } finally {
      await mcp.close();
    }
  };

  it("is not compiled when the tool is listed", async () => {
    // A reference to nowhere made the compiler throw, and with it the listing of every tool of every server.
    const broken = { type: "object", properties: { owner: { $ref: "#/$defs/nowhere" } } };
    const mcp = await connect(await mcpServer([{ name: "find", inputSchema: fine, outputSchema: broken }, { name: "note", inputSchema: fine }]));
    try {
      expect(mcp.tools().map((tool) => tool.name)).toEqual(["crm.find", "crm.note"]);
      expect(validate(mcp.tools()[0]!.outputSchema!, {})).toBe("value could not be checked: its schema cannot be used: can't resolve reference #/$defs/nowhere from id #");
    } finally {
      await mcp.close();
    }
  });

  it("still refuses an output that does not match it", async () => {
    const schema = { type: "object", properties: { total: { type: "number" } }, required: ["total"] };
    expect(await call(schema, { total: 3 })).toEqual({ total: 3 });
    await expect(call(schema, { total: "three" })).rejects.toThrow("Structured content does not match the tool's output schema: value.total must be number");
    // A default in the schema is not added to what the tool returned.
    expect(await call({ type: "object", properties: { page: { type: "number", default: 1 } } }, { total: 3 })).toEqual({ total: 3 });
  });

  it("is given the time every schema gets, and no more", async () => {
    // Twenty-eight characters against a pattern that backtracks: seconds, on the thread that serves every tenant.
    const schema = { type: "object", properties: { q: { type: "string", pattern: "^(a+)+$" } } };
    const output = { q: `${"a".repeat(28)}b` };
    const start = performance.now();
    expect(await call(schema, output)).toEqual(output);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
