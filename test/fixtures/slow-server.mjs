// An MCP server that can be told to stall, so a test can kill its client at an exact moment.
// Usage: node slow-server.mjs <dir>. Every write is appended to <dir>/writes.jsonl as it takes effect.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const dir = process.argv[2];
const log = join(dir, "writes.jsonl");
const number = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false };
const tools = [
  { name: "read", inputSchema: number, annotations: { readOnlyHint: true } },
  { name: "append", inputSchema: number, annotations: {} },
  { name: "upsert", inputSchema: number, annotations: { idempotentHint: true } },
];
const server = new Server({ name: "slow", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const { name, arguments: args, _meta } = params;
  if (name !== "read") {
    const key = _meta?.["byrote/idempotencyKey"];
    const seen = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    if (!(name === "upsert" && seen.some((write) => write.key === key))) appendFileSync(log, `${JSON.stringify({ name, n: args.n, key })}\n`);
  }
  if (existsSync(join(dir, `stall-${name}-${args.n}`))) {
    writeFileSync(join(dir, "stalled"), name);
    await new Promise(() => setInterval(() => {}, 1000));
  }
  return { content: [{ type: "text", text: JSON.stringify({ n: args.n }) }] };
});
await server.connect(new StdioServerTransport());
// A stalled call keeps a timer alive: without this, a client killed mid-call leaves the server running.
process.stdin.on("end", () => process.exit(0));
