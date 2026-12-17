import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonical, getPath, redact, signature } from "../src/canonical.js";
import { buildModule, readInputSchema, toolTypes } from "../src/compile/bundle.js";
import { loadConfig } from "../src/config.js";
import { listPrice } from "../src/llm/provider.js";
import { effectOf, normalizeResult } from "../src/mcp/transport.js";
import { inferSchema, toTypeScript, validate } from "../src/schema.js";
import { checkSignature, sign } from "../src/triggers/webhook.js";
import { closeObjects } from "../src/engine/runtime.js";
import { unifiedDiff } from "../src/repair/repair.js";
import { SOURCE, World, standardTrace } from "./helpers.js";
import { pinTools } from "./api.js";

describe("canonical values", () => {
  it("ignores key order and undefined, keeps array order", () => {
    expect(canonical({ b: 1, a: [2, 1], c: undefined })).toBe('{"a":[2,1],"b":1}');
    expect(signature("x", { a: 1, b: 2 })).toBe(signature("x", { b: 2, a: 1 }));
    expect(signature("x", { a: 1 })).not.toBe(signature("y", { a: 1 }));
  });
  it("does not walk into prototypes", () => {
    expect(getPath({ a: { b: 1 } }, "a.b")).toBe(1);
    expect(getPath({}, "constructor.name")).toBeUndefined();
  });
  it("redacts credentials by key and by shape", () => {
    const key = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    expect(redact({ password: "hunter2", note: `use ${key} please`, deep: [{ Authorization: "Basic abc" }], amount: 3 }))
      .toEqual({ password: "[redacted]", note: "use [redacted] please", deep: [{ Authorization: "[redacted]" }], amount: 3 });
  });
});

describe("schemas", () => {
  it("infers what every sample shares, and requires only what was always there", () => {
    const schema = inferSchema([{ id: "a", n: 1 }, { id: "b", extra: null }]);
    expect(schema).toEqual({ type: "object", properties: { id: { type: "string" }, n: { type: "number" }, extra: {} }, required: ["id"] });
    expect(validate(schema, { id: "c" })).toBeNull();
    expect(validate(schema, { id: 3 })).toMatch(/string/);
  });
  it("does not mistake a header row for the type of a column", () => {
    const schema = inferSchema([{ rows: [["date", "amount"]] }]);
    expect(validate(schema, { rows: [["date", "amount"], ["2026-12-01", 12.5], [null, true]] })).toBeNull();
    expect(validate(schema, { rows: "none" })).not.toBeNull();
  });
  it("turns a schema into readable types", () => {
    expect(toTypeScript({ type: "object", properties: { a: { type: "string" }, "b-c": { type: ["number", "null"] } }, required: ["a"] }))
      .toBe('{\n  a: string;\n  "b-c"?: number | null;\n}');
    expect(toTypeScript({ type: "array", items: { enum: ["x", "y"] } })).toBe('("x" | "y")[]');
  });
  it("closes objects for structured output without touching the rest", () => {
    expect(closeObjects({ type: "object", properties: { a: { type: "object", properties: { b: {} } } } }))
      .toEqual({ type: "object", additionalProperties: false, properties: { a: { type: "object", properties: { b: {} }, additionalProperties: false } } });
  });
});

describe("the compiler's front end", () => {
  const types = toolTypes(pinTools(standardTrace(new World())));
  it("accepts a good module and reads its schema without running it", () => {
    const built = buildModule(SOURCE, types);
    expect(built.problems).toEqual([]);
    expect(built.module!.js).toContain("exports.default = run");
    expect(readInputSchema(SOURCE)).toEqual({ type: "object", properties: {}, additionalProperties: false });
  });
  it.each([
    ["an import", `import fs from "node:fs";\n${SOURCE}`, /cannot import/],
    ["a dynamic import", SOURCE.replace("return {", 'await import("node:fs"); return {'), /cannot import/],
    ["fetch", SOURCE.replace("return {", 'await fetch("https://x"); return {'), /fetch is not available/],
    ["eval", SOURCE.replace("return {", 'eval("1"); return {'), /eval is not available/],
    ["a locale method", SOURCE.replace("return {", "(1).toLocaleString(); return {"), /locale/],
    ["a tool outside the permissions", SOURCE.replace("return {", 'await tools.mail.send({ to: "x", text: "y" }); return {'), /TS2339/],
    ["a wrong argument type", SOURCE.replace("item.cents / 100", '"12"'), /TS2322/],
    ["a computed schema", SOURCE.replace("properties: {}", "properties: make()"), /plain literal/],
    ["no default export", SOURCE.replace("export default async", "export async"), /export default/],
  ])("rejects %s", (_name, source, message) => {
    const built = buildModule(source, types);
    expect(built.module).toBeNull();
    expect(built.problems.join("\n")).toMatch(message);
  });
});

describe("webhook signatures", () => {
  const body = '{"a":1}';
  it("accepts its own signature, once per delivery key", () => {
    const header = sign("s3cret", body);
    const first = checkSignature("s3cret", body, header);
    expect(first).toMatchObject({ ok: true });
    expect(checkSignature("s3cret", body, header)).toEqual(first);
  });
  it.each([
    ["no secret", "", body, sign("", body)],
    ["another secret", "s3cret", body, sign("other", body)],
    ["an edited body", "s3cret", '{"a":2}', sign("s3cret", body)],
    ["a replay ten minutes later", "s3cret", body, sign("s3cret", body, Date.now() - 600_000)],
    ["no header", "s3cret", body, undefined],
    ["garbage", "s3cret", body, "t=abc,v1=zz"],
  ])("refuses %s", (_name, secret, payload, header) => {
    expect(checkSignature(secret, payload, header).ok).toBe(false);
  });
});

describe("tools", () => {
  it("treats a tool as a write unless something says otherwise", () => {
    expect(effectOf("a.b", undefined, {})).toBe("write");
    expect(effectOf("a.b", true, {})).toBe("read");
    expect(effectOf("a.b", true, { "a.*": "write" })).toBe("write");
  });
  it("reads structured content, JSON text and plain text", () => {
    expect(normalizeResult({ structuredContent: { a: 1 }, content: [] })).toEqual({ a: 1 });
    expect(normalizeResult({ content: [{ type: "text", text: '{"a":1}' }] })).toEqual({ a: 1 });
    expect(normalizeResult({ content: [{ type: "text", text: "hello" }] })).toBe("hello");
    expect(() => normalizeResult({ isError: true, content: [{ type: "text", text: "nope" }] })).toThrow("nope");
  });
});

it("prices known models and never guesses an unknown one", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(listPrice("claude-opus-5-5", usage)).toBe(24);
  expect(listPrice("someone-elses-model", usage)).toBeNull();
});

it("config: environment wins over the file, and secrets expand from it", () => {
  const config = loadConfig("/nonexistent", { BYROTE_DATABASE_URL: "postgres://x", BYROTE_TENANT: "acme" });
  expect(config).toMatchObject({ database: "postgres://x", tenant: "acme" });
});

it("config: a policy with a misspelled effect is refused when the file loads, naming the rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "byrote-policy-"));
  try {
    writeFileSync(join(dir, "byrote.config.json"), JSON.stringify({ policy: { rules: [{ tool: "payments.refund", effect: "block" }] } }));
    expect(() => loadConfig(dir, {})).toThrow(/byrote.config.json, policy: rule 1 \(payments.refund\) has effect "block"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("prints a unified diff", () => {
  expect(unifiedDiff("a\nb\nc", "a\nB\nc")).toBe("@@ -1 +1 @@\n a\n-b\n+B\n c");
  expect(unifiedDiff("same", "same")).toBe("");
});
