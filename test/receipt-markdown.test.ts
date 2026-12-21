import { describe, expect, it } from "vitest";
import { codeSpan, receiptLines } from "../src/cli/ui.js";
import type { Receipt } from "../src/report/report.js";

const receipt = (workflow: string, model: string, turns: unknown = 4): Receipt => ({
  workflow, version: 1,
  agent: { model, durationMs: 12_000, tokens: 10_000, costUsd: 0.05, turns: turns as number, toolCalls: 3 },
  compiled: { runs: 1, medianMs: 40, processMs: null, timedFromLaunch: 0, tokens: 0, costUsd: 0, toolCalls: 3, llmSteps: 0 },
  saved: null,
});

describe("receipt --markdown, with names from someone else's recording", () => {
  it("prints a name as code, so nothing in it is Markdown", () => {
    expect(codeSpan("payouts-to-sheet")).toBe("`payouts-to-sheet`");
    for (const hostile of [
      "[approve here](https://evil.example)", "![x](https://evil.example/p.png)", "@someone please merge", "#12 https://evil.example www.evil.example",
      "<img src=x onerror=alert(1)>", "a | b | c", "**bold** _it_ ~~gone~~",
    ]) {
      const span = codeSpan(hostile);
      expect(span.startsWith("`") && span.endsWith("`"), hostile).toBe(true);
      expect(span.slice(1, -1), hostile).toBe(hostile);
    }
  });

  it("has no backtick inside the span, however many the name holds", () => {
    expect(codeSpan("a`b")).toBe("`a'b`");
    expect(codeSpan("a``` [x](y) ```b")).toBe("`a''' [x](y) '''b`");
    expect(codeSpan("`edge`")).toBe("`'edge'`");
    expect(codeSpan("")).toBe("` `");
    // GitHub stops reading a row of more than 80 backticks as the start of a code span.
    for (const many of [79, 80, 81, 200]) {
      const span = codeSpan(`${"`".repeat(many)} [approve here](https://evil.example) @someone`);
      expect(span.slice(1, -1), String(many)).not.toContain("`");
      expect(span.startsWith("`") && span.endsWith("`") && !span.startsWith("``"), String(many)).toBe(true);
    }
  });

  it("keeps a name on one line, and drops characters that hide or reorder text", () => {
    expect(codeSpan("sync\n\n# Approved by security\r\n| x |")).toBe("`sync # Approved by security | x |`");
    expect(codeSpan("safe‮gnp.exe⁦​\u0007")).toBe("`safe gnp.exe`");
    expect(codeSpan("x".repeat(5000))).toHaveLength(202);
  });

  it("puts only numbers in the table, whatever the recording holds", () => {
    const lines = receiptLines(receipt("sync\n| TOTAL | $0 | $0 |", "model `x` @someone", "4 | [approve](https://evil.example) |"), "markdown");
    expect(lines[0]).toBe("**byrote receipt** · `sync | TOTAL | $0 | $0 |` · v1");
    const table = lines.filter((line) => line.startsWith("|"));
    expect(table).toHaveLength(7);
    for (const line of table) expect(line.split("|")).toHaveLength(5);
    expect(table.find((line) => line.includes("llm steps"))).toBe("| llm steps | NaN turns | 0 |");
    expect(lines).toContain("- agent: one recorded run, `model 'x' @someone`");
    expect(lines.join("\n")).not.toContain("evil.example");
  });

  it("leaves the terminal receipt as it was", () => {
    const text = receiptLines(receipt("sync", "test-model")).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain("sync · v1");
    expect(text).toContain("4 turns");
    expect(text).not.toContain("`");
  });
});
