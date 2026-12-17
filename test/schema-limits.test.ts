import { describe, expect, it } from "vitest";
import { SCHEMA_LIMITS, schemaProblem, validate } from "../src/schema.js";
import type { JsonSchema } from "../src/types.js";

const seq = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const props = (n: number, make: (i: number) => unknown): JsonSchema => ({ type: "object", properties: Object.fromEntries(seq(n, (i) => [`k${i}`, make(i)])) });
const nested = (levels: number): JsonSchema => {
  let schema: JsonSchema = { type: "string" };
  for (let i = 0; i < levels; i++) schema = { type: "object", properties: { a: schema } };
  return schema;
};
const ms = (work: () => void): number => {
  const start = performance.now();
  work();
  return performance.now() - start;
};
/** The largest `n` for which `make(n)` is still within the limits. */
const largest = (make: (n: number) => JsonSchema): number => {
  let low = 1;
  let high = 1;
  while (!schemaProblem(make(high))) high *= 2;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (schemaProblem(make(middle))) high = middle - 1;
    else low = middle;
  }
  return low;
};

// A schema can be a tenant's, and it is prepared on the thread that serves every tenant.
describe("a schema that costs too much to prepare", () => {
  it("is refused for its size before any of it is compiled", () => {
    // 3,000 properties with a pattern each: compiled, this held the thread for a second.
    const patterned = props(3000, (i) => ({ type: "string", pattern: `^x${i}$` }));
    const typed = props(3000, () => ({ type: "string" }));
    for (const [schema, reason] of [[patterned, "has too many patterns to check: more than 256"], [typed, "is too large to check: it holds more than 3000 keys and values"]] as const) {
      let verdict: string | null = null;
      expect(ms(() => (verdict = validate(schema, {})))).toBeLessThan(100);
      expect(verdict).toBe(`value could not be checked: its schema ${reason}`);
      // The refusal is kept with the schema: asked again, it is not walked again.
      expect(validate(schema, {})).toBe(verdict);
    }
  });

  it("is refused for its depth instead of overflowing the stack", () => {
    for (const levels of [40, 500, 50_000]) {
      expect(validate(nested(levels), {}), String(levels)).toBe("value could not be checked: its schema is too deep to check: it nests more than 64 levels");
    }
    expect(validate(nested(31), { a: { a: 1 } })).toBe("value.a.a must be object");
  });

  it("names the limit it passes, and takes what is just within it", () => {
    const { patterns, alternatives, chars } = SCHEMA_LIMITS;
    const patterned = (n: number) => props(n, (i) => ({ pattern: `^x${i}$` }));
    expect(validate(patterned(patterns), { k0: "x0" })).toBeNull();
    expect(validate(patterned(patterns + 1), {})).toMatch(/its schema has too many patterns to check: more than 256$/);
    const byName = (n: number): JsonSchema => ({ patternProperties: Object.fromEntries(seq(n, (i) => [`^p${i}_`, true])) });
    expect(validate(byName(patterns), { p1_a: 1 })).toBeNull();
    expect(validate(byName(patterns + 1), {})).toMatch(/too many patterns to check/);

    for (const [key, article] of [["oneOf", "a"], ["anyOf", "an"], ["allOf", "an"]] as const) {
      const list = (n: number): JsonSchema => ({ [key]: seq(n, (i) => (key === "allOf" ? { not: { const: -i - 1 } } : { const: i })) });
      expect(validate(list(alternatives), 3), key).toBeNull();
      expect(validate(list(alternatives + 1), 3), key).toBe(`value could not be checked: its schema has ${article} ${key} of more than 64 alternatives, which is too many to check`);
    }

    expect(validate({ type: "string", description: "d".repeat(chars - 100) }, "a")).toBeNull();
    expect(validate({ type: "string", description: "d".repeat(chars) }, "a")).toMatch(/its schema is too large to check: it holds more than 262144 characters of text$/);
    expect(validate({ properties: { ["k".repeat(chars + 1)]: true } }, {})).toMatch(/characters of text$/);

    const fits = largest((n) => props(n, () => ({ type: "string" })));
    expect(fits).toBe(748);
    expect(validate(props(fits, () => ({ type: "string" })), { k1: 1 })).toBe("value.k1 must be string");
    expect(validate(props(fits + 1, () => ({ type: "string" })), {})).toMatch(/keys and values$/);
  });

  it("is told so without being read to the end", () => {
    const long = seq(3_000_000, (i) => ({ const: i }));
    for (const schema of [{ enum: long }, { prefixItems: long }, { $defs: { a: { enum: long }, b: { enum: long } } }]) {
      let problem: string | null = null;
      expect(ms(() => (problem = schemaProblem(schema)))).toBeLessThan(50);
      expect(problem).toMatch(/keys and values$/);
    }
    // An object is the exception: its keys are listed before the first is counted. Nothing below them is read.
    const wide = Object.fromEntries(seq(300_000, (i) => [`k${i}`, { enum: long }]));
    expect(schemaProblem({ properties: wide })).toMatch(/keys and values$/);
  });

  it("is prepared in good time in every expensive shape that fits the limits", () => {
    const { alternatives, patterns } = SCHEMA_LIMITS;
    const lists = (key: string, n: number, make: (i: number) => unknown) => props(Math.ceil(n / alternatives), (c) => ({ [key]: seq(Math.min(alternatives, n - c * alternatives), make) }));
    const shapes: Record<string, (n: number) => JsonSchema> = {
      "typed properties": (n) => props(n, () => ({ type: "string" })),
      "patterns, then typed properties": (n) => props(n, (i) => (i < patterns ? { type: "string", pattern: `^x${i}$` } : { type: "string" })),
      "formats": (n) => props(n, () => ({ format: "date-time" })),
      "defaults and bounds": (n) => props(n, (i) => ({ type: "number", default: i, minimum: 0, maximum: 9 })),
      "oneOf lists of types": (n) => lists("oneOf", n, () => ({ type: "string" })),
      "oneOf lists of objects": (n) => lists("oneOf", n, (i) => ({ type: "object", properties: { kind: { const: i } }, required: ["kind"] })),
      "allOf lists": (n) => lists("allOf", n, (i) => ({ properties: { [`p${i}`]: { type: "string" } } })),
      "allOf of oneOf lists": (n) => ({ allOf: seq(Math.min(alternatives, Math.ceil(n / alternatives)), () => ({ oneOf: seq(Math.min(alternatives, n), () => ({ type: "string" })) })) }),
      "if, then, else": (n) => lists("allOf", n, (i) => ({ if: { properties: { a: { const: i } } }, then: { required: ["b"] }, else: { required: ["c"] } })),
      "references": (n) => ({ $defs: Object.fromEntries(seq(n, (i) => [`d${i}`, { type: "string" }])), ...props(n, (i) => ({ $ref: `#/$defs/d${i}` })) }),
      "unevaluated properties": (n) => ({ type: "object", unevaluatedProperties: false, allOf: seq(Math.min(alternatives, Math.ceil(n / alternatives)), (c) => ({ anyOf: seq(Math.min(alternatives, n), (i) => ({ properties: { [`k${c}_${i}`]: true } })) })) }),
      "contains": (n) => props(n, (i) => ({ type: "array", contains: { const: i } })),
    };
    for (const [name, make] of Object.entries(shapes)) {
      const schema = make(largest(make));
      // On the machine the limits were set on, the slowest of these takes 52 ms as the first schema of a process
      // and 18 ms after that. The bound here is for a slower machine.
      expect(ms(() => validate(schema, {})), name).toBeLessThan(1000);
      expect(validate(schema, 1), name).not.toMatch(/could not be checked/);
    }
  });
});

describe("a pattern too large for the regular expression engine", () => {
  it("is a reason, not a throw, though it fits every limit", () => {
    // V8 builds a pattern on first use and only then finds it too large: no limit above sees it.
    const schema: JsonSchema = { type: "string", pattern: "(a{250}){250}".padEnd(60_000, "x") };
    expect(schemaProblem(schema)).toBeNull();
    const verdict = validate(schema, "a");
    expect(verdict).toMatch(/^value could not be checked: its schema cannot be run: /);
    expect(verdict!.length).toBeLessThan(400);
  });
});
