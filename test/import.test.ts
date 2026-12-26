import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSession, sessionTrace } from "../src/record/import.js";
import type { ToolDef } from "../src/types.js";

// A real Claude Code session on the demo servers, cut down to the fields the importer reads.
const file = readFileSync(join(import.meta.dirname, "fixtures/sessions/claude-code.jsonl"), "utf8");
const lines = file.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
const write = (items: unknown[]) => `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;

const def = (name: string, effect: "read" | "write"): ToolDef => {
  const [server, tool] = name.split(".") as [string, string];
  return { name, server, tool, inputSchema: { type: "object" }, effect, idempotent: false };
};
const tools = [def("payments.list_payouts", "read"), def("sheets.get_rows", "read"), def("sheets.append_rows", "write")];

/** The session with one block changed, wherever it is. */
const edited = (match: (block: any) => boolean, change: (block: any) => void) => {
  const copy = structuredClone(lines);
  for (const line of copy) for (const block of Array.isArray(line.message?.content) ? line.message.content : []) if (match(block)) change(block);
  return write(copy);
};

describe("importing a Claude Code session", () => {
  it("keeps every MCP call with its real arguments and output, in order", () => {
    const session = readSession(file);
    expect(session.model).toBe("claude-opus-5-5");
    expect(session.task).toMatch(/^Every morning, pull yesterday's payouts/);
    expect(session.otherTools).toEqual([]);
    const { trace, dropped } = sessionTrace(session, tools, { name: "payouts" });
    expect(dropped).toEqual([]);
    expect(trace.calls.map((call) => [call.tool, call.effect])).toEqual([
      ["sheets.get_rows", "read"], ["payments.list_payouts", "read"], ["sheets.append_rows", "write"],
    ]);
    expect(trace.calls.every((call) => call.error === undefined && call.output !== undefined)).toBe(true);
    expect((trace.calls[2]!.args as { rows: unknown[] }).rows).toHaveLength(14);
    expect(trace.source).toBe("import:claude-code");
    // The file has tokens and no price, and a price is never made up.
    expect(trace.usage.outputTokens).toBeGreaterThan(0);
    expect(trace.costUsd).toBeNull();
  });

  it("redacts a secret before anything is stored", () => {
    const text = edited((block) => block.type === "tool_use" && block.name === "mcp__sheets__get_rows", (block) => {
      block.input.api_key = "abc";
      block.input.note = "Bearer abcdefghijklmnopqrstuvwxyz";
    });
    const { trace } = sessionTrace(readSession(text), tools, { name: "payouts" });
    expect(trace.calls[0]!.args).toMatchObject({ api_key: "[redacted A]", note: "Bearer [redacted B]" });
  });

  it("refuses a call whose result is missing", () => {
    const copy = lines.filter((line) => !(Array.isArray(line.message?.content) && line.message.content.some((block: any) => block.type === "tool_result")));
    expect(() => readSession(write(copy))).toThrow(/has no result in the file/);
  });

  it("refuses a result the client cut short, instead of guessing the rest", () => {
    const text = edited((block) => block.type === "tool_result", (block) => {
      block.content = [{ type: "text", text: "Error: MCP tool \"get_rows\" response (61000 tokens) exceeds maximum allowed tokens (25000)." }];
    });
    expect(() => readSession(text)).toThrow(/cut short/);
  });

  it("refuses tools it cannot replay unless told they did not matter", () => {
    const text = edited((block) => block.type === "tool_use" && block.name === "mcp__sheets__get_rows", (block) => {
      block.name = "Bash";
    });
    expect(() => sessionTrace(readSession(text), tools, { name: "payouts" })).toThrow(/--allow-other-tools/);
    const { trace, dropped } = sessionTrace(readSession(text), tools, { name: "payouts", allowOtherTools: true });
    expect(dropped).toEqual(["Bash"]);
    expect(trace.calls).toHaveLength(2);
  });

  it("refuses a server this folder does not have", () => {
    expect(() => sessionTrace(readSession(file), tools.slice(0, 1), { name: "payouts" })).toThrow(/mcp__sheets__get_rows/);
  });

  it("refuses calls made by a subagent", () => {
    const copy = structuredClone(lines);
    copy.find((line) => line.type === "assistant" && line.message.content.some((block: any) => block.type === "tool_use"))!.isSidechain = true;
    expect(() => readSession(write(copy))).toThrow(/subagent/);
  });

  it("refuses a Codex session and says why", () => {
    const codex = write([{ type: "session_meta", payload: {} }, { type: "response_item", payload: { type: "custom_tool_call", name: "exec" } }]);
    expect(() => readSession(codex)).toThrow(/Codex calls MCP tools from code/);
  });
});
