import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { anthropicProvider } from "../src/llm/anthropic.js";
import { serveHttp } from "../src/mcp/serve.js";
import { Byrote } from "./api.js";
import { until, World } from "./helpers.js";

const bin = join(import.meta.dirname, "../bin/byrote.js");

/** A client opens in the old protocol or in the new one. An agent may speak either. */
const ERAS = [["2025-11-25", "legacy"], ["2026-07-28", { pin: "2026-07-28" }]] as const;

it.each(ERAS)("proxy: any MCP client can be recorded, through stdio, on %s", async (version, mode) => {
  const dir = mkdtempSync(join(tmpdir(), "byrote-proxy-"));
  const server = join(import.meta.dirname, "fixtures/slow-server.mjs");
  writeFileSync(join(dir, "byrote.config.json"), JSON.stringify({ mcpServers: { slow: { command: process.execPath, args: [server, dir] } } }));
  const client = new Client({ name: "some-agent", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "proxy", "nightly"], cwd: dir }));
  expect(client.getNegotiatedProtocolVersion()).toBe(version);
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["slow__append", "slow__read", "slow__upsert"]);
  expect(await client.callTool({ name: "slow__read", arguments: { n: 1 } })).toMatchObject({ content: [{ text: '{"n":1}' }] });
  expect(await client.callTool({ name: "slow__append", arguments: { n: 1 } })).toMatchObject({ isError: true });
  await client.close();
  const project = await Byrote.open({ root: dir });
  const trace = await until(() => project.store.getTrace("nightly"), "the recording");
  expect(trace.calls.map((call) => [call.tool, call.error === undefined])).toEqual([["slow.read", true], ["slow.append", false]]);
  await project.close();
});

it.each(ERAS)("the endpoint for spawned agents needs its one-off token, on %s", async (version, mode) => {
  const world = new World();
  const endpoint = await serveHttp(world.tools, async (tool) => ({ tool }));
  expect((await fetch(endpoint.url, { method: "POST", body: "{}" })).status).toBe(401);
  expect((await fetch(endpoint.url, { method: "POST", body: "{}", headers: { authorization: "Bearer nope" } })).status).toBe(401);
  const client = new Client({ name: "agent", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } } }));
  expect(client.getNegotiatedProtocolVersion()).toBe(version);
  expect(await client.callTool({ name: "shop__list", arguments: {} })).toMatchObject({ content: [{ text: '{"tool":"shop.list"}' }] });
  await client.close();
  await endpoint.close();
});

it.each(ERAS)("the endpoint tells a call that its client stopped waiting for it, on %s", async (_version, mode) => {
  const world = new World();
  /** Whether the client had left by the time the answer was ready. */
  const left: Record<string, boolean> = {};
  const endpoint = await serveHttp(world.tools, async (_tool, args, gone) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    left[(args as { id: string }).id] = gone!.aborted;
    return "late";
  });
  const connect = async () => {
    const client = new Client({ name: "agent", version: "1" }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } } }));
    return client;
  };
  const call = (client: Client, id: string, timeout: number) => client.callTool({ name: "sheet__append", arguments: { id, euros: 1 } }, { timeout }).then(() => "answered", () => "gave up");
  const [one, other] = [await connect(), await connect()];
  expect(await call(one, "a", 100)).toBe("gave up");
  expect(await until(async () => "a" in left && left, "the first call to end")).toEqual({ a: true });
  expect(await call(other, "same number, later", 100)).toBe("gave up");
  await until(async () => "same number, later" in left, "the second call to end");
  expect(left["same number, later"]).toBe(true);
  // Both clients count their requests from the same number, so the endpoint cannot always tell whose call it was.
  // It then says nothing, rather than telling a client that still waits for its answer.
  expect(await Promise.all([call(one, "b", 100), call(other, "c", 5000)])).toEqual(["gave up", "answered"]);
  expect(left.c).toBe(false);
  await Promise.all([one.close(), other.close()]);
  await endpoint.close();
});

describe("the Anthropic provider, against a scripted API", () => {
  const before = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
  let close = () => {};
  afterEach(() => {
    close();
    for (const [name, value] of [["ANTHROPIC_API_KEY", before.key], ["ANTHROPIC_BASE_URL", before.url]] as const) value === undefined ? delete process.env[name] : (process.env[name] = value);
  });
  const script = async (turns: { content: Record<string, unknown>[]; stop: string }[]) => {
    const requests: Record<string, unknown>[] = [];
    const http = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body) as Record<string, unknown>);
      const { content, stop } = turns.shift()!;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      emit("message_start", { message: { id: "msg", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
      content.forEach((block, index) => {
        const tool = block.type === "tool_use";
        emit("content_block_start", { index, content_block: tool ? { ...block, input: {} } : { type: "text", text: "" } });
        emit("content_block_delta", { index, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
        emit("content_block_stop", { index });
      });
      emit("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 100 } });
      emit("message_stop", {});
      res.end();
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    close = () => void http.close();
    process.env.ANTHROPIC_API_KEY = "test";
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    return requests;
  };

  it("loops over tool calls, returns failures to the model, and adds up the cost", async () => {
    const requests = await script([
      { stop: "tool_use", content: [{ type: "tool_use", id: "t1", name: "shop__list", input: {} }, { type: "tool_use", id: "t2", name: "mail__send", input: { to: "x", text: "y" } }] },
      { stop: "end_turn", content: [{ type: "text", text: "All done." }] },
    ]);
    const world = new World();
    const result = await anthropicProvider("claude-opus-5-5").runAgent({
      system: "s", task: "go", tools: world.tools,
      call: async (tool) => { if (tool === "mail.send") throw new Error("not allowed"); return { items: [] }; },
    });
    expect(result).toMatchObject({ text: "All done.", turns: 2, usage: { inputTokens: 2000, outputTokens: 200 } });
    expect(result.costUsd).toBeCloseTo(0.012);
    const messages = requests[1]!.messages as { role: string; content: unknown }[];
    expect(messages.at(-1)).toMatchObject({ role: "user", content: [{ tool_use_id: "t1", content: '{"items":[]}' }, { tool_use_id: "t2", is_error: true, content: "not allowed" }] });
  });

  it("asks for structured output, and treats a refusal as an error", async () => {
    const requests = await script([{ stop: "end_turn", content: [{ type: "text", text: '{"a":1}' }] }, { stop: "refusal", content: [] }]);
    const provider = anthropicProvider("claude-opus-5-5");
    expect((await provider.complete({ system: "s", prompt: "p", schema: { type: "object" } })).json).toEqual({ a: 1 });
    expect(requests[0]).toMatchObject({ model: "claude-opus-5-5", output_config: { format: { type: "json_schema" } } });
    await expect(provider.complete({ system: "s", prompt: "p" })).rejects.toMatchObject({ code: "LLM_ERROR" });
  });
});
