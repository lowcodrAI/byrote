import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { OutOfTime, timed } from "./timed.js";
import type { Json, JsonSchema } from "./types.js";

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void;
const OPTIONS = { strict: false, allErrors: true, useDefaults: true } as const;

/**
 * What a schema may hold. A schema can be a tenant's: its module's inputSchema, its server's tool schemas, the
 * schema its module hands to llm(). Preparing one costs time on the thread that serves every tenant, a few
 * microseconds for each key and value, far more once a list of alternatives or of patterns grows long, and a few
 * hundred levels of nesting end in a stack overflow. Past any of these limits a schema is not prepared at all.
 */
export const SCHEMA_LIMITS: SchemaLimits = { entries: 3_000, depth: 64, patterns: 256, alternatives: 64, chars: 256 * 1024 };

export interface SchemaLimits {
  /** Keys and values, counted together. */
  entries: number;
  /** Levels of nesting, of objects and of lists. */
  depth: number;
  /** `pattern`s, and the keys of `patternProperties`. */
  patterns: number;
  /** Members of one `oneOf`, `anyOf` or `allOf`. */
  alternatives: number;
  /** Characters, of keys and of strings. */
  chars: number;
}

/** A second bound, for a shape nobody measured: a schema within the limits that still takes this long is given up on. */
const PREPARE_MS = 250;
const PATTERN_MS = 250;
const UNCHECKED = "value could not be checked";
/** Whether a reason from validate() says that the value was not checked at all, and not that it is wrong. */
export const unchecked = (reason: string): boolean => reason.startsWith(UNCHECKED);

/**
 * Why a schema is too much to prepare, as the end of a sentence that starts with "its schema", or null.
 * One walk, which stops at the first limit it passes. What it costs is set by the limits, not by the schema,
 * but for an object with very many keys: the language lists them all before it hands over the first.
 */
export function schemaProblem(schema: unknown, limits: SchemaLimits = SCHEMA_LIMITS): string | null {
  let entries = 0;
  let patterns = 0;
  let chars = 0;
  const large = `is too large to check: it holds more than ${limits.entries} keys and values`;
  const walk = (node: unknown, depth: number): string | null => {
    if (++entries > limits.entries) return large;
    if (typeof node === "string") return (chars += node.length) > limits.chars ? `is too large to check: it holds more than ${limits.chars} characters of text` : null;
    if (typeof node !== "object" || node === null) return null;
    if (depth >= limits.depth) return `is too deep to check: it nests more than ${limits.depth} levels`;
    if (Array.isArray(node)) {
      for (const item of node) {
        const problem = walk(item, depth + 1);
        if (problem) return problem;
      }
      return null;
    }
    for (const key in node) {
      const value = (node as Record<string, unknown>)[key];
      if (++entries > limits.entries) return large;
      if ((chars += key.length) > limits.chars) return `is too large to check: it holds more than ${limits.chars} characters of text`;
      if (key === "pattern" && typeof value === "string") patterns++;
      // Each of its keys is a regular expression.
      if (key === "patternProperties" && typeof value === "object" && value !== null) for (const _ in value) if (++patterns > limits.patterns) break;
      if (patterns > limits.patterns) return `has too many patterns to check: more than ${limits.patterns}`;
      // The code for a oneOf nests once per alternative, and its cost grows with the square of their number.
      if ((key === "oneOf" || key === "anyOf" || key === "allOf") && Array.isArray(value) && value.length > limits.alternatives) {
        return `has ${key === "oneOf" ? "a" : "an"} ${key} of more than ${limits.alternatives} alternatives, which is too many to check`;
      }
      const problem = walk(value, depth + 1);
      if (problem) return problem;
    }
    return null;
  };
  return walk(schema, 0);
}

// Says whether a schema is a schema, and compiles none of them. Each schema is compiled by an instance of its
// own: a compile is cut off when it takes too long, and an instance cut off in the middle is not one to use again.
// An instance also keeps every schema it compiles for as long as it lives, and a server compiles new ones for each run.
const meta = new Ajv2020(OPTIONS);
addFormats(meta);

/** A schema's check, or the reason it has none. Kept with the schema: a refusal costs a walk once, not each time. */
const prepared = new WeakMap<JsonSchema, ValidateFunction | string>();
/** Whether a schema carries a regular expression of its author's. Most do not, and are checked without a clock. */
const patterned = new WeakMap<JsonSchema, boolean>();
/** Schemas whose patterns ran out of time once. They are not run again: each run would hold the thread for its whole allowance. */
const tooSlow = new WeakSet<JsonSchema>();

function hasPattern(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasPattern);
  if (typeof node !== "object" || node === null) return false;
  return "pattern" in node || "patternProperties" in node || Object.values(node).some(hasPattern);
}

function prepare(schema: JsonSchema): ValidateFunction | string {
  // Walked before anything else touches it: even a copy of a schema with a million keys takes its time.
  const problem = schemaProblem(schema);
  if (problem) return `${UNCHECKED}: its schema ${problem}`;
  const { $schema: _dialect, $id: _id, ...rest } = schema;
  try {
    if (!meta.validateSchema(rest)) return `${UNCHECKED}: its schema is not a JSON Schema: ${meta.errorsText(meta.errors, { dataVar: "schema" }).slice(0, 300)}`;
    const check = timed(PREPARE_MS, () => {
      // ajv's optimizer is for code compiled once and run for as long as a process lives. A schema here is
      // compiled for a run, and without the optimizer that takes between a half and a quarter of the time.
      const ajv = new Ajv2020({ ...OPTIONS, validateSchema: false, code: { optimize: false } });
      addFormats(ajv);
      return ajv.compile(rest);
    });
    patterned.set(schema, hasPattern(rest));
    return check;
  } catch (error) {
    if (error instanceof OutOfTime) return `${UNCHECKED}: its schema takes longer than ${PREPARE_MS} ms to prepare`;
    // A reference to nowhere, a type that is no type: the compiler threw, and its caller would have had to catch it.
    return `${UNCHECKED}: its schema cannot be used: ${String((error as Error).message).slice(0, 300)}`;
  }
}

/** Null when valid, else a readable reason. Fills in defaults on `value`. It does not throw, whatever the schema. */
export function validate(schema: JsonSchema, value: unknown): string | null {
  if ((schema as unknown) === true) return null;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return `${UNCHECKED}: ${schema == null ? "it has no schema" : "its schema is not a JSON Schema: it is not an object"}`;
  let check = prepared.get(schema);
  if (check === undefined) {
    check = prepare(schema);
    prepared.set(schema, check);
  }
  if (typeof check === "string") return check;
  if (!patterned.get(schema)) return check(value) ? null : explain(check.errors ?? []);
  // A schema can be a tenant's (its module's inputSchema, its server's tool schemas) and the value its module's:
  // `"pattern": "^(a+)+$"` against thirty characters holds this thread for seconds, and twice as long for each one more.
  const slow = `${UNCHECKED}: a pattern in its schema takes longer than ${PATTERN_MS} ms on it. Use one that does not backtrack`;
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
