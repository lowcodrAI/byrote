// An MCP server that speaks the protocol of the day it is told.
// Usage: node era-server.mjs <old|new|both|strict|late|exits|late-exits> <dir>. Every start and every call is a line in <dir>/log.
//   old    revisions up to 2025-11-25, which open with `initialize`
//   new    revision 2026-07-28 only
//   both   whichever the client opens with
//   strict both, and checks what a tool returned after it ran, as a server built on the SDK's McpServer does
//   late   new, and slower to start than a client waits for it to say so
//   exits  old, and dies on any message before `initialize`, as servers on some SDKs do; late-exits is slow to start too
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fromJsonSchema, inputRequired, McpServer, Server } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const [, , mode, dir] = process.argv;
const log = (line) => appendFileSync(join(dir, "log"), `${line}\n`);
log("start");

const total = { type: "object", properties: { total: { type: "number" } }, required: ["total"] };
const read = { inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const write = { inputSchema: { type: "object" } };
const tools = [
  { name: "read", ...read }, { name: "write", ...write },
  { name: "read_big", ...read },
  { name: "read_asks", ...read }, { name: "write_asks", ...write }, { name: "write_waits", ...write },
  { name: "read_wrong", ...read, outputSchema: total }, { name: "write_wrong", ...write, outputSchema: total },
  { name: "write_broken", ...write },
];
const call = (name) => {
  log(name);
  if (name.endsWith("_asks")) return inputRequired({ inputRequests: { sure: inputRequired.elicit({ message: "Sure?", requestedSchema: { type: "object", properties: {} } }) } });
  if (name.endsWith("_waits")) return inputRequired({ requestState: "come back with this" });
  if (name.endsWith("_wrong")) return { content: [], structuredContent: { total: "three" } };
  // Not a list of parts: the SDK refuses to send this, once the tool has run.
  if (name.endsWith("_broken")) return { content: "done" };
  return { content: [{ type: "text", text: JSON.stringify({ did: name.endsWith("_big") ? "x".repeat(12 * 1024 * 1024) : name }) }] };
};
const build = () => {
  const server = new Server({ name: "era", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({ tools }));
  server.setRequestHandler("tools/call", async ({ params }) => call(params.name));
  return server;
};
const strict = () => {
  const server = new McpServer({ name: "era", version: "1.0.0" });
  server.registerTool("write_wrong", { inputSchema: fromJsonSchema(write.inputSchema), outputSchema: fromJsonSchema(total) }, async () => call("write_wrong"));
  return server;
};

if (mode === "old") await build().connect(new StdioServerTransport());
else if (mode === "new") serveStdio(build, { legacy: "reject" });
else if (mode === "both") serveStdio(build);
else if (mode === "strict") serveStdio(strict);
else if (mode === "late") setTimeout(() => serveStdio(build, { legacy: "reject" }), 3500);
else {
  // By hand: no SDK of ours behaves this way.
  if (mode === "late-exits") await new Promise((resolve) => setTimeout(resolve, 3500));
  let open = false;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (!open && method !== "initialize") process.exit(1);
    open = true;
    if (id === undefined) continue;
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "era", version: "1.0.0" } }
      : method === "tools/list" ? { tools } : call(params.name);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }
}
process.stdin.on("end", () => process.exit(0));
