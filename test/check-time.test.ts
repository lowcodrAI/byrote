import { describe, expect, it } from "vitest";
import { validate } from "../src/schema.js";
import type { JsonSchema } from "../src/types.js";

const ms = (work: () => void): number => {
  const start = performance.now();
  work();
  return performance.now() - start;
};

// A pattern is not the only thing in a schema that takes long on a value its author chose.
describe("a check that takes too long without any pattern", () => {
  it("is stopped at its allowance, and not run again", () => {
    // uniqueItems compares each item with every other: these 16,000 took three seconds, and twice as many took twelve.
    const unique: JsonSchema = { type: "array", uniqueItems: true };
    const items = Array.from({ length: 16_000 }, (_, i) => ({ i }));
    let verdict: string | null = null;
    expect(ms(() => (verdict = validate(unique, items)))).toBeLessThan(1500);
    expect(verdict).toBe("value could not be checked: its schema takes longer than 250 ms on it");
    expect(ms(() => (verdict = validate(unique, items)))).toBeLessThan(50);
    expect(verdict).toBe("value could not be checked: its schema takes longer than 250 ms on it");
  });

  it("is run to its end when it is short", () => {
    const unique: JsonSchema = { type: "array", uniqueItems: true };
    expect(validate(unique, [{ i: 1 }, { i: 2 }])).toBeNull();
    expect(validate(unique, [{ i: 1 }, { i: 1 }])).toMatch(/^value must NOT have duplicate items/);
    // A megabyte of ordinary rows is far within the allowance.
    const rows = Array.from({ length: 5000 }, (_, i) => ({ id: `row_${i}`, email: `u${i}@example.test`, at: "2026-12-17T10:00:00Z", note: "n".repeat(120) }));
    const schema: JsonSchema = { type: "array", items: { type: "object", properties: { id: { type: "string" }, email: { type: "string", format: "email" }, at: { type: "string", format: "date-time" } }, required: ["id"] } };
    expect(validate(schema, rows)).toBeNull();
  });
});
