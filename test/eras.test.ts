import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnswerRefused, connectServers, ToolAsks, ToolFailure, type ToolTransport } from "../src/mcp/transport.js";
import { authorize } from "../src/policy.js";
import type { Json } from "../src/types.js";
import { activate, open, runOnce, SOURCE, traceOf } from "./helpers.js";

// MCP has two protocols: up to revision 2025-11-25 a client opens with `initialize`, from 2026-07-28 on every request
// stands alone. A server may speak one or both. Whichever it is, a write leaves byrote once.

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) await each();
});
const invoke = (mcp: ToolTransport, name: string): Promise<Json> => {
  const effect = mcp.tools().find((tool) => tool.name === name)!.effect;
  const decision = authorize({ tool: name, args: {}, effect }, { policy: { rules: [{ tool: "*", effect: "allow" }] }, granted: null });
  if (decision.effect !== "allow") throw new Error("expected a permit");
  return mcp.invoke(decision.permit, name, {});
};
const failure = (mcp: ToolTransport, name: string): Promise<Error> => invoke(mcp, name).then((output) => { throw new Error(`${name} answered ${JSON.stringify(output)}`); }, (error: Error) => error);

async function stdio(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "byrote-era-"));
  const mcp = await connectServers({
    mcpServers: { era: { command: process.execPath, args: [join(import.meta.dirname, "fixtures/era-server.mjs"), mode, dir] } }, effects: {}, idempotent: [], root: dir,
  });
  cleanup.push(() => mcp.close());
  return { mcp, log: () => readFileSync(join(dir, "log"), "utf8").trim().split("\n") };
}

/** A server by hand, so that it can break in the middle of a call. It counts the calls it gets. */
async function byHand(era: "old" | "new", onCall: (response: ServerResponse, id: number) => void) {
  const calls: string[] = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    let raw = "";
    for await (const part of request) raw += part;
    const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: { name: string; protocolVersion: string } };
    const reply = (result: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { ...(era === "new" ? { resultType: "complete" } : {}), ...result } }));
    if (id === undefined) return void response.writeHead(202).end();
    if (era === "old" && method === "initialize") return void reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "by-hand", version: "1" } });
    if (era === "new" && method === "server/discover") return void reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "by-hand", version: "1" }, ttlMs: 0, cacheScope: "private" });
    if (method === "tools/list") return void reply({ tools: [{ name: "pay", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
    if (method !== "tools/call") return void response.writeHead(400).end();
    calls.push(params.name);
    onCall(response, id);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const mcp = await connectServers({ mcpServers: { bank: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, tenant: true } }, effects: {}, idempotent: [], root: process.cwd() });
  cleanup.push(() => mcp.close());
  return { mcp, calls };
}

describe("a server over stdio", () => {
  it.each(["old", "new", "both"])("that speaks %s is started once, listed and called", async (mode) => {
    const { mcp, log } = await stdio(mode);
    expect(mcp.tools()).toHaveLength(9);
    expect(await invoke(mcp, "era.read")).toEqual({ did: "read" });
    expect(await invoke(mcp, "era.write")).toEqual({ did: "write" });
    expect(log()).toEqual(["start", "read", "write"]);
  });

  it("may answer with as much as one over HTTP", async () => {
    // The SDK closes the connection at 10 MB unless told otherwise.
    const { mcp } = await stdio("both");
    expect(((await invoke(mcp, "era.read_big")) as { did: string }).did).toHaveLength(12 * 1024 * 1024);
  });

  it.each(["exits", "late-exits"])("that dies when asked which protocol it speaks (%s) is started again, and opened the old way", async (mode) => {
    const { mcp, log } = await stdio(mode);
    expect(await invoke(mcp, "era.write")).toEqual({ did: "write" });
    expect(log()).toEqual(["start", "start", "write"]);
  });

  it("that speaks only the new protocol, and is slow to start, is not lost for that", async () => {
    const { mcp, log } = await stdio("late");
    expect(await invoke(mcp, "era.write")).toEqual({ did: "write" });
    expect(log().filter((line) => line !== "start")).toEqual(["write"]);
  });

  it("that is not there is reported", async () => {
    const connecting = connectServers({ mcpServers: { gone: { command: "byrote-no-such-command" } }, effects: {}, idempotent: [], root: process.cwd() });
    // Windows starts a shell that finds no command and exits, so the reason is not the same everywhere.
    await expect(connecting).rejects.toMatchObject({ code: "TOOL_UNAVAILABLE", message: expect.stringContaining("could not connect to the MCP servers") });
  });
});

describe("a tool that asks for input instead of answering", () => {
  it.each(["era.write_asks", "era.write_waits"])("%s: the outcome is unknown, and the write is not sent again", async (name) => {
    const { mcp, log } = await stdio("new");
    const error = await failure(mcp, name);
    expect(error).toBeInstanceOf(ToolAsks);
    expect(error.message).toBe(`${name} asked for more input, which byrote cannot give`);
    expect(log()).toEqual(["start", name.slice(4)]);
  });

  it("a read that asks has failed, for certain, and is not made again", async () => {
    const { mcp, log } = await stdio("new");
    expect(await failure(mcp, "era.read_asks")).toBeInstanceOf(ToolFailure);
    expect(log()).toEqual(["start", "read_asks"]);
  });

  it("is the same on the old protocol, where the server says that it could not ask", async () => {
    const { mcp, log } = await stdio("old");
    expect(await failure(mcp, "era.write_asks")).toBeInstanceOf(ToolAsks);
    expect(await failure(mcp, "era.read_asks")).toBeInstanceOf(ToolFailure);
    expect(log()).toEqual(["start", "write_asks", "read_asks"]);
  });

  it("a run waits for a person, who reads why", async () => {
    const bench = await open();
    await activate(bench);
    bench.world.before = (tool) => { if (tool === "sheet.append") throw new ToolAsks(tool); };
    expect((await runOnce(bench)).status).toBe("waiting");
    const [question] = await bench.project.store.listApprovals({ kind: "in_doubt" });
    expect(question).toMatchObject({
      title: "Did sheet.append happen?", details: { reason: "The write was sent, but sheet.append asked for more input, which byrote cannot give." },
    });
    await bench.project.close();
  });
});

describe("a write that was made", () => {
  it.each(["old", "new"])("counts as made when its answer does not match its schema, on a server that speaks %s", async (mode) => {
    const { mcp, log } = await stdio(mode);
    expect(await invoke(mcp, "era.write_wrong")).toEqual({ total: "three" });
    // The same answer from a read is refused before a script acts on it.
    expect(await failure(mcp, "era.read_wrong")).toMatchObject({ message: "Structured content does not match the tool's output schema: value.total must be number" });
    expect(log()).toEqual(["start", "write_wrong", "read_wrong"]);
  });

  it.each([["old", "era.write_broken"], ["new", "era.write_broken"], ["strict", "era.write_wrong"]])("is in doubt when its own server refuses the answer (%s, %s)", async (mode, name) => {
    const { mcp, log } = await stdio(mode);
    const error = await failure(mcp, name);
    expect(error).toBeInstanceOf(AnswerRefused);
    expect(error.message).toMatch(/^the server refused its own tool's answer \((Invalid tools\/call result|Output validation error): /);
    expect(log()).toEqual(["start", name.slice(4)]);
  });

  it.each([
    ["Output validation error: 'twelve' is not of type 'number'", AnswerRefused],
    ["Unexpected return type from tool: int", AnswerRefused],
    ["MCP error -32602: Output validation error: Invalid structured content for tool pay: []", AnswerRefused],
    ["MCP error -32602: Invalid structured content for tool pay: []", AnswerRefused],
    ["MCP error -32602: Tool pay has an output schema but no structured content was provided", AnswerRefused],
    ["MCP error -32602: MCP error -32602: Invalid tools/call result: []", AnswerRefused],
    ["Client does not support form elicitation.", ToolAsks],
    // Before the tool ran, or in the server's own words: that is a no.
    ["MCP error -32602: Input validation error: Invalid arguments for tool pay: []", ToolFailure],
    ["The account is closed. Output validation error", ToolFailure],
  ])("is in doubt or not by what the server says: %s", async (message, outcome) => {
    const json = { "content-type": "application/json" };
    const asResult = await byHand("old", (response, id) => void response.writeHead(200, json).end(JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: message }] } })));
    expect(await failure(asResult.mcp, "bank.pay")).toBeInstanceOf(outcome);
    const asError = await byHand("old", (response, id) => void response.writeHead(200, json).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message } })));
    expect(await failure(asError.mcp, "bank.pay")).toBeInstanceOf(outcome);
  });

  it("is a failed step like another when the tool may be called again", async () => {
    const bench = await open({ trace: (world) => traceOf(world, [["shop.list", {}], ["sheet.upsert", { id: "a", euros: 12 }], ["sheet.upsert", { id: "b", euros: 34.5 }]]) });
    await activate(bench, SOURCE.replace("sheet.append", "sheet.upsert"));
    bench.world.before = (tool) => { if (tool === "sheet.upsert") throw new AnswerRefused("Output validation error: no total"); };
    // Not TOOL_UNAVAILABLE, which is a lost connection: nothing may take over from that one.
    expect(await runOnce(bench)).toMatchObject({ status: "failed", error: { code: "TOOL_ERROR" } });
    expect(await bench.project.store.listApprovals({ kind: "in_doubt" })).toEqual([]);
    await bench.project.close();
  });

  it("waits for a person then, who reads why", async () => {
    const bench = await open();
    await activate(bench);
    bench.world.before = (tool) => { if (tool === "sheet.append") throw new AnswerRefused("Output validation error: no total"); };
    expect((await runOnce(bench)).status).toBe("waiting");
    const [question] = await bench.project.store.listApprovals({ kind: "in_doubt" });
    expect(question).toMatchObject({ details: { reason: "The write was sent, but the server refused its own tool's answer (Output validation error: no total)." } });
    await bench.project.close();
  });

  it("is in doubt when the connection drops before its answer, and is not sent again", async () => {
    const { mcp, calls } = await byHand("new", (response) => response.destroy());
    expect(await failure(mcp, "bank.pay")).not.toBeInstanceOf(ToolFailure);
    expect(calls).toEqual(["pay"]);
  });

  it("is in doubt when its answer is too large to take", async () => {
    const { mcp, calls } = await byHand("new", (response) => {
      response.writeHead(200, { "content-type": "application/json" });
      const megabyte = Buffer.alloc(1024 * 1024, " ");
      for (let i = 0; i < 33; i++) response.write(megabyte);
      response.end();
    });
    const error = await failure(mcp, "bank.pay");
    expect(error.message).toMatch(/answered with more than 33554432 bytes/);
    // A ToolFailure or a ByroteError would both be taken for a write that never left.
    expect(error.name).toBe("Error");
    expect(calls).toEqual(["pay"]);
  });
});

describe("a number that revision 2026-07-28 gave a meaning", () => {
  const answering = (code: number) => (response: ServerResponse, id: number) =>
    void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "no" } }));

  it.each([-32020, -32022])("%i: the server refused the call, which was not made, and is not sent again behind the journal's back", async (code) => {
    const { mcp, calls } = await byHand("new", answering(code));
    expect(await failure(mcp, "bank.pay")).toBeInstanceOf(ToolFailure);
    expect(calls).toEqual(["pay"]);
  });

  it.each([-32020, -32021, -32022])("%i: says nothing on the old protocol, so the write is in doubt", async (code) => {
    const { mcp, calls } = await byHand("old", answering(code));
    const error = await failure(mcp, "bank.pay");
    expect(error).toMatchObject({ code, message: "no" });
    expect(error).not.toBeInstanceOf(ToolFailure);
    expect(calls).toEqual(["pay"]);
  });
});
