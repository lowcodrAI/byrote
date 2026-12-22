import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { addressGuardedFetch, connectServers } from "../src/mcp/transport.js";

// The MCP server is the tenant's, and so is the size of what it answers. Whoever reads it buffers all of it,
// on the heap every tenant shares.

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const stop = (server: Server) => {
  server.closeAllConnections();
  server.close();
};

it("cuts off an answer from a tenant's server at the size limit", async () => {
  const megabyte = Buffer.alloc(1024 * 1024, "x");
  const server = createServer((_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    for (let i = 0; i < 3; i++) response.write(megabyte);
    response.end();
  });
  const url = await listen(server);
  try {
    const tooLong = await (addressGuardedFetch as (refuse: (address: string) => boolean, maxBytes?: number) => typeof fetch)(() => false, 1024 * 1024)(url);
    await expect(tooLong.text()).rejects.toThrow(/answered with more than 1048576 bytes/);
    // Under the limit, the same answer arrives whole.
    expect((await (await addressGuardedFetch(() => false)(url)).text()).length).toBe(3 * 1024 * 1024);
  } finally {
    stop(server);
  }
});

it("refuses a tenant's server whose list of tools has too many pages", async () => {
  let pages = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    let raw = "";
    for await (const part of request) raw += part;
    const message = JSON.parse(raw);
    if (message.id === undefined) return void response.writeHead(202).end();
    const reply = (answer: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }));
    if (message.method === "server/discover") return void reply({ error: { code: -32601, message: "Method not found" } });
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "paged", version: "1" } }
      // 150 pages and then an end, so a build without the limit fails this test instead of running for ever.
      : { tools: [{ name: `t${++pages}`, inputSchema: { type: "object" } }], ...(pages < 150 ? { nextCursor: `page-${pages}` } : {}) };
    reply({ result });
  });
  const url = await listen(server);
  try {
    const connecting = connectServers({ mcpServers: { paged: { url: `${url}/mcp`, tenant: true } }, effects: {}, idempotent: [], root: process.cwd() });
    await expect(connecting).rejects.toThrow(/paged lists more than 100 pages of tools/);
    expect(pages).toBe(100);
  } finally {
    stop(server);
  }
});
