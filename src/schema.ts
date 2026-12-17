import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { OutOfTime, timed } from "./timed.js";
import type { Json, JsonSchema } from "./types.js";

const ajv = new Ajv2020({ strict: false, allErrors: true, useDefaults: true });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const compiled = new WeakMap<JsonSchema, ValidateFunction>();

const PATTERN_MS = 250;
/** Whether a schema carries a regular expression of its author's. Most do not, and are checked without a clock. */
const patterned = new WeakMap<JsonSchema, boolean>();
/** Schemas whose patterns ran out of time once. They are not run again: each run would hold the thread for its whole allowance. */
const tooSlow = new WeakSet<JsonSchema>();

function hasPattern(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasPattern);
  if (typeof node !== "object" || node === null) return false;
  return "pattern" in node || "patternProperties" in node || Object.values(node).some(hasPattern);
}

/** Null when valid, else a readable reason. Fills in defaults on `value`. */
export function validate(schema: JsonSchema, value: unknown): string | null {
  let check = compiled.get(schema);
  if (!check) {
    const { $schema: _dialect, $id: _id, ...rest } = schema;
    check = ajv.compile(rest);
    compiled.set(schema, check);
    patterned.set(schema, hasPattern(rest));
  }
  if (!patterned.get(schema)) return check(value) ? null : explain(check.errors ?? []);
  // A schema can be a tenant's (its module's inputSchema, its server's tool schemas) and the value its module's:
  // `"pattern": "^(a+)+$"` against thirty characters holds this thread for seconds, and twice as long for each one more.
  const slow = `value could not be checked: a pattern in its schema takes longer than ${PATTERN_MS} ms on it. Use one that does not backtrack`;
  if (tooSlow.has(schema)) return slow;
  const run = check;
  try {
    return timed(PATTERN_MS, () => run(value)) ? null : explain(check.errors ?? []);
  } catch (error) {
    if (!(error instanceof OutOfTime)) throw error;
    tooSlow.add(schema);
    return slow;
  }
}

/** One line per kind of problem: fourteen rows with the same fault are one fault. */
function explain(errors: ErrorObject[]): string {
  const counts = new Map<string, number>();
  for (const { instancePath, message } of errors) {
    const line = `value${instancePath.replace(/\/\d+(?=\/|$)/g, "[]").replace(/\//g, ".")} ${message}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts].map(([line, count]) => (count > 1 ? `${line} (${count} times)` : line)).join("; ");
}

const typeOf = (value: Json): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? "number" : typeof value;

/**
 * The shape shared by every recorded sample: a key is required only if it was always there.
 * This is what "the tool still returns what the script was built on" means.
 */
export function inferSchema(samples: Json[]): JsonSchema {
  const kinds = [...new Set(samples.map(typeOf))].sort();
  if (kinds.length === 0) return {};
  const variants = kinds.map((kind): JsonSchema => {
    const matching = samples.filter((sample) => typeOf(sample) === kind);
    if (kind === "array") {
      const items = (matching as Json[][]).flat();
      // Rows of cells, as in a spreadsheet: a header row says nothing about the rows to come.
      if (tabular(matching as Json[][])) return { type: "array", items: { type: "array", items: { type: ["string", "number", "boolean", "null"] } } };
      return items.length ? { type: "array", items: inferSchema(items) } : { type: "array" };
    }
    if (kind === "object") {
      const objects = matching as { [key: string]: Json }[];
      const keys = [...new Set(objects.flatMap((o) => Object.keys(o)))];
      return {
        type: "object",
        properties: Object.fromEntries(keys.map((key) => [key, inferSchema(objects.filter((o) => key in o).map((o) => o[key]!))])),
        required: keys.filter((key) => objects.every((o) => key in o)),
      };
    }
    return { type: kind };
  });
  // A field only ever seen as null says nothing about its type.
  if (kinds.length === 1 && kinds[0] === "null") return {};
  return variants.length === 1 ? variants[0]! : { anyOf: variants };
}

const tabular = (samples: Json[][]): boolean => {
  const rows = samples.flat();
  return rows.length > 0 && rows.every((row) => Array.isArray(row) && row.every((cell) => cell === null || typeof cell !== "object"));
};

/** JSON Schema → TypeScript type text, for the declarations the script is checked against. */
export function toTypeScript(schema: JsonSchema | boolean | undefined, depth = 0): string {
  if (schema === undefined || schema === true || depth > 12) return "any";
  if (schema === false) return "never";
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ") || "never";
  const union = (schema.anyOf ?? schema.oneOf) as JsonSchema[] | undefined;
  if (union) return union.map((s) => wrap(toTypeScript(s, depth + 1))).join(" | ");
  if (Array.isArray(schema.allOf)) return (schema.allOf as JsonSchema[]).map((s) => wrap(toTypeScript(s, depth + 1))).join(" & ");
  const types = Array.isArray(schema.type) ? (schema.type as string[]) : schema.type ? [schema.type as string] : schema.properties ? ["object"] : [];
  if (types.length > 1) return types.map((type) => wrap(toTypeScript({ ...schema, type }, depth + 1))).join(" | ");
  switch (types[0]) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `${wrap(toTypeScript(schema.items as JsonSchema | undefined, depth + 1))}[]`;
    case "object": {
      const properties = Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>);
      const extra = schema.additionalProperties;
      if (!properties.length) return extra === false ? "Record<string, never>" : `Record<string, ${extra && typeof extra === "object" ? toTypeScript(extra as JsonSchema, depth + 1) : "any"}>`;
      const required = new Set((schema.required ?? []) as string[]);
      const pad = "  ".repeat(depth + 1);
      const lines = properties.map(([key, value]) => {
        const doc = typeof value.description === "string" ? `${pad}/** ${value.description.replace(/\*\//g, "").replace(/\s+/g, " ")} */\n` : "";
        return `${doc}${pad}${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}${required.has(key) ? "" : "?"}: ${toTypeScript(value, depth + 1)};`;
      });
      return `{\n${lines.join("\n")}\n${"  ".repeat(depth)}}`;
    }
    default:
      return "any";
  }
}

const wrap = (type: string): string => (/[|&]/.test(type) && !type.startsWith("{") ? `(${type})` : type);
