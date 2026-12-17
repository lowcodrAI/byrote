import v8 from "node:v8";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { validate } from "../src/schema.js";
import type { JsonSchema } from "../src/types.js";

// validate() is called where a run is in flight: an exception from it is caught, if at all, far from its cause.
describe("a schema the compiler cannot use", () => {
  it("gets a reason, not an exception", () => {
    const broken = [
      { type: "strnig" }, { properties: 5 }, { type: "object", required: "id" }, { $ref: "#/$defs/nowhere" }, { type: "string", pattern: "(" },
      { type: "string", format: 3 }, [], "string",
    ];
    for (const schema of broken) {
      let verdict: string | null = null;
      expect(() => (verdict = validate(schema as never, "a")), JSON.stringify(schema)).not.toThrow();
      expect(verdict, JSON.stringify(schema)).toMatch(/^value could not be checked: its schema (is not a JSON Schema|cannot be used): ./);
      // The reason is kept with the schema, as a check is.
      expect(validate(schema as never, "a")).toBe(verdict);
    }
    expect(validate(undefined as never, "a")).toBe("value could not be checked: it has no schema");
    expect(validate(null as never, "a")).toBe("value could not be checked: it has no schema");
    expect(validate(true as never, "a")).toBeNull();
    expect(validate({ type: "strnig" }, "a")).toBe("value could not be checked: its schema is not a JSON Schema: schema/type must be equal to one of the allowed values, schema/type must be array, schema/type must match a schema in anyOf");
  });
});

describe("a schema compiled on its own", () => {
  it("checks as before: defaults, formats, references", () => {
    const value: Record<string, unknown> = { at: "2026-12-17T10:00:00Z", owner: { name: "Ada" } };
    const schema: JsonSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://example.test/order.json", type: "object",
      $defs: { person: { type: "object", properties: { name: { type: "string" }, boss: { $ref: "#/$defs/person" } }, required: ["name"] } },
      properties: { at: { type: "string", format: "date-time" }, n: { type: "number", default: 3 }, owner: { $ref: "#/$defs/person" } },
      required: ["at"], additionalProperties: false,
    };
    expect(validate(schema, value)).toBeNull();
    expect(value.n).toBe(3);
    expect(validate(schema, { at: "yesterday", owner: { name: "Ada", boss: { name: 1 } }, extra: 1 })).toBe(
      'value must NOT have additional properties; value.at must match format "date-time"; value.owner.boss.name must be string',
    );
  });

  it("is let go when its owner lets go of it", () => {
    // A server prepares the schemas of a version again for each run. One validator for all of them kept every one:
    // 20,000 small schemas held 130 MB.
    v8.setFlagsFromString("--expose-gc");
    const collect = vm.runInNewContext("gc") as () => void;
    const used = () => {
      collect();
      return process.memoryUsage().heapUsed / 1024 / 1024;
    };
    const fresh = (i: number): JsonSchema => ({ type: "object", properties: { id: { type: "string" }, n: { type: "number", minimum: i } }, required: ["id"], additionalProperties: false });
    for (let i = 0; i < 200; i++) validate(fresh(i), { id: "a" });
    const before = used();
    for (let i = 0; i < 5000; i++) expect(validate(fresh(i), { id: "a", n: i - 1 })).toBe(`value.n must be >= ${i}`);
    expect(used() - before).toBeLessThan(10);
  });
});
