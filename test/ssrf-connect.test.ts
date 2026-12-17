import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { serveHttp } from "../src/mcp/serve.js";
import { addressGuardedFetch, connectServers, publicFetch } from "../src/mcp/transport.js";
import { World } from "./helpers.js";

it("a tenant's MCP URL is checked where the socket connects, so a name cannot rebind to a private address", async () => {
  const server = createServer((_, response) => response.end("reached"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    // "localhost" stands for a name that resolved to a public address when it was saved, and to loopback now.
    await expect(publicFetch(`http://localhost:${port}/`)).rejects.toThrow(/private address/);
    await expect(publicFetch(`http://127.0.0.1:${port}/`)).rejects.toThrow(/private address/);
    await expect(publicFetch(`http://[::1]:${port}/`)).rejects.toThrow(/private address/);
    await expect(publicFetch(`http://[::ffff:127.0.0.1]:${port}/`)).rejects.toThrow(/private address/);
    await expect(publicFetch(`http://[::ffff:7f00:1]:${port}/`)).rejects.toThrow(/private address/);
    const open = addressGuardedFetch(() => false);
    expect(await (await open(`http://localhost:${port}/`)).text()).toBe("reached");
  } finally {
    server.close();
  }
});

it("the guarded fetch carries a whole MCP session, streaming included", async () => {
  const world = new World();
  const endpoint = await serveHttp(world.tools, async (tool) => ({ tool }));
  const client = new Client({ name: "byrote", version: "1" });
  const fetch = addressGuardedFetch(() => false);
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } }, fetch }) as never);
  expect(await client.callTool({ name: "shop__list", arguments: {} })).toMatchObject({ content: [{ text: '{"tool":"shop.list"}' }] });
  await client.close();
  await endpoint.close();
});

it("does not pass on the body of an error, so a tenant cannot read what a server answers through error text", async () => {
  const server = createServer((_, response) => response.writeHead(404).end("INTERNAL-SECRET-BODY"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const answer = await addressGuardedFetch(() => false)(`http://127.0.0.1:${port}/`);
    expect(answer.status).toBe(404);
    expect(await answer.text()).toBe("");
  } finally {
    server.close();
  }
});

it("drops a tenant server's error body when the operator allows private addresses too", async () => {
  const server = createServer((_, response) => response.writeHead(404).end("INTERNAL-SECRET-BODY"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    // What the platform builds for a tenant's server under BYROTE_ALLOW_PRIVATE_URLS=1: tenant, but not publicOnly.
    const connecting = connectServers({ mcpServers: { x: { url: `http://127.0.0.1:${port}/mcp`, tenant: true } }, effects: {}, idempotent: [], root: process.cwd() });
    await expect(connecting).rejects.toThrow(/could not connect/);
    await expect(connecting).rejects.not.toThrow(/INTERNAL-SECRET-BODY/);
  } finally {
    server.close();
  }
});
