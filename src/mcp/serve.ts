import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { serveStdio as serveProcess } from "@modelcontextprotocol/server/stdio";
import type { Json, JsonSchema, ToolDef } from "../types.js";
import { VERSION } from "../version.js";

export type CallHandler = (tool: string, args: Json) => Promise<Json>;

/** Tool names cannot contain dots in every client, so `stripe.list` is exposed as `stripe__list`. */
export const exposedName = (tool: ToolDef): string => `${tool.server}__${tool.tool}`;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
}

/** What an MCP client sees. The list is asked for each time, because it can change. */
export interface Toolset {
  list(): Promise<McpTool[]>;
  call(name: string, args: Json): Promise<Json>;
}

const relay = (tools: ToolDef[], handler: CallHandler): Toolset => {
  const byName = new Map(tools.map((tool) => [exposedName(tool), tool]));
  return {
    list: async () => tools.map((tool) => ({ name: exposedName(tool), description: tool.description ?? "", inputSchema: tool.inputSchema, readOnly: tool.effect === "read" })),
    async call(name, args) {
      const tool = byName.get(name);
      if (!tool) throw new Error(`unknown tool ${name}`);
      return handler(tool.name, args);
    },
  };
};

function buildServer(toolset: Toolset, instructions?: string): Server {
  const server = new Server({ name: "byrote", version: VERSION }, { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) });
  server.setRequestHandler("tools/list", async () => ({
    tools: (await toolset.list()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: "object" as const, ...tool.inputSchema },
      annotations: { readOnlyHint: tool.readOnly },
    })),
  }));
  server.setRequestHandler("tools/call", async (request) => {
    try {
      const output = await toolset.call(request.params.name, (request.params.arguments ?? {}) as Json);
      return { content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
    }
  });
  return server;
}

export const serveStdio = (tools: ToolDef[], handler: CallHandler): Promise<void> => serveToolset(relay(tools, handler));

export async function serveToolset(toolset: Toolset, instructions?: string): Promise<void> {
  // A client opens in its own protocol, old or new, and gets a server that speaks it.
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    serveProcess(() => {
      const server = buildServer(toolset, instructions);
      server.onclose = resolve;
      return server;
    });
  });
}

/** A loopback MCP endpoint with a one-off bearer token, for agents we spawn ourselves. */
export async function serveHttp(tools: ToolDef[], handler: CallHandler): Promise<{ url: string; token: string; close(): Promise<void> }> {
  const token = randomBytes(24).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const mcp = createMcpHandler(() => buildServer(relay(tools, handler)));
  const http = createServer((req, res) => {
    void (async () => {
      const given = Buffer.from(req.headers.authorization ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const answer = await mcp.fetch(webRequest(req, gone.signal));
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      if (answer.body) await pipeline(Readable.fromWeb(answer.body as import("node:stream/web").ReadableStream), res);
      else res.end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    token,
    close: async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await mcp.close();
    },
  };
}

/** What the SDK's handler reads. Its own adapter for Node brings a web framework, and this endpoint has one kind of request. */
function webRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  return new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: "POST", headers, body: Readable.toWeb(req) as ReadableStream, duplex: "half", signal } as RequestInit);
}
