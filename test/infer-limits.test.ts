import { describe, expect, it } from "vitest";
import { inferSchema, schemaProblem, validate } from "../src/schema.js";
import type { Json } from "../src/types.js";

const seq = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const ms = (work: () => void): number => {
  const start = performance.now();
  work();
  return performance.now() - start;
};

// The samples are what a tool returned: a tenant's server chooses their size and their shape.
describe("the schema inferred from what a tool returned", () => {
  it("is read in one pass, whatever the number of keys", () => {
    // Every object with a key of its own: a pass for each key took four seconds on these 16,000.
    const rows: Json = seq(16_000, (i) => ({ [`key_${i}`]: i }));
    let schema = {};
    expect(ms(() => (schema = inferSchema([rows])))).toBeLessThan(1000);
    // More keys than a schema may hold are the keys of a dictionary, not the fields of a record.
    expect(schema).toEqual({ type: "array", items: { type: "object" } });
    expect(validate(schema, rows)).toBeNull();
  });

  it("can always be checked: the deepest levels are let go until it can", () => {
    // 900 fields with a type each are more than a schema may hold. Which fields there are is kept, their types are not.
    const record = Object.fromEntries(seq(900, (i) => [`field_${i}`, i % 2 ? `v${i}` : { id: i, tags: ["a"] }]));
    const flat = inferSchema([record]);
    expect(schemaProblem(flat)).toBeNull();
    expect(validate(flat, record)).toBeNull();
    const { field_7: _dropped, ...partial } = record;
    expect(validate(flat, partial)).toBe("value must have required property 'field_7'");

    // Sixteen levels are read. What lies deeper is taken as it comes.
    let nested: Json = "leaf";
    for (let i = 0; i < 40; i++) nested = i % 2 ? [nested] : { child: nested, n: i };
    const deep = inferSchema([nested]);
    expect(schemaProblem(deep)).toBeNull();
    expect(validate(deep, nested)).toBeNull();
    expect(validate(deep, [{ child: [{ child: 3, n: "x" }], n: 38 }])).toBe("value[].child[].child must be array; value[].child[].n must be number");

    // 100,000 levels: reading them all overflowed the stack.
    let bottomless: Json = 1;
    for (let i = 0; i < 100_000; i++) bottomless = [bottomless];
    const sixteen = inferSchema([bottomless]);
    expect(validate(sixteen, bottomless)).toBeNull();
    expect(validate(sixteen, [[2]])).toBe("value[][] must be array");
  });

  it("is the same schema as before for an ordinary sample", () => {
    const pulls = seq(30, (i) => ({
      id: i, title: `PR ${i}`, draft: i % 2 === 0, merged_at: i % 3 ? null : "2026-12-17T10:00:00Z", body: i % 5 ? "text" : null,
      user: { login: `u${i}`, id: i, site_admin: false }, labels: seq(i % 3, (l) => ({ id: l, name: `l${l}` })),
      head: { ref: "a", repo: { id: 1, owner: { login: "o" }, ...(i % 4 ? {} : { fork: true }) } },
    }));
    expect(inferSchema([pulls])).toEqual({
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "number" }, title: { type: "string" }, draft: { type: "boolean" }, merged_at: { anyOf: [{ type: "null" }, { type: "string" }] }, body: { anyOf: [{ type: "null" }, { type: "string" }] },
          user: { type: "object", properties: { login: { type: "string" }, id: { type: "number" }, site_admin: { type: "boolean" } }, required: ["login", "id", "site_admin"] },
          labels: { type: "array", items: { type: "object", properties: { id: { type: "number" }, name: { type: "string" } }, required: ["id", "name"] } },
          head: {
            type: "object",
            properties: {
              ref: { type: "string" },
              repo: { type: "object", properties: { id: { type: "number" }, owner: { type: "object", properties: { login: { type: "string" } }, required: ["login"] }, fork: { type: "boolean" } }, required: ["id", "owner"] },
            },
            required: ["ref", "repo"],
          },
        },
        required: ["id", "title", "draft", "merged_at", "body", "user", "labels", "head"],
      },
    });
  });

  it("takes a key for a key, whatever every object answers to", () => {
    // `"constructor" in {}` is true: a field of that name, missing from one sample, was read off the prototype
    // as a function, and the schema that came of it, with "function" for a type, could not be compiled.
    const schema = inferSchema([{ constructor: "acme", toString: 1 }, { id: 2 }]);
    expect(schema).toEqual({ type: "object", properties: { constructor: { type: "string" }, toString: { type: "number" }, id: { type: "number" } }, required: [] });
    expect(validate(schema, { constructor: "acme", toString: 1, id: 2 })).toBeNull();
  });
});
