// A small JSON Schema checker for the v1 schemas: the keywords they use, no more. No dependencies.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "v1", "schemas");
const cache = new Map();

export function schema(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(readFileSync(join(DIR, name.endsWith(".json") ? name : `${name}.json`), "utf8")));
  return cache.get(name);
}

const typeOf = (value) => (value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
const fits = (value, type) => typeOf(value) === type || (type === "number" && typeof value === "number");

/** Problems with `value` against the named schema, as "path: problem" lines. Empty when it conforms. */
export function check(name, value) {
  return walk(schema(name), value, "$");
}

function walk(s, value, path) {
  if (s.$ref) return walk(schema(s.$ref), value, path);
  const out = [];
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((type) => fits(value, type))) return [`${path}: is ${typeOf(value)}, want ${types.join(" or ")}`];
  }
  if ("const" in s && value !== s.const) out.push(`${path}: must be ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(value)) out.push(`${path}: must be one of ${s.enum.join(", ")}`);
  if (typeof value === "string") {
    if (s.minLength !== undefined && value.length < s.minLength) out.push(`${path}: shorter than ${s.minLength}`);
    if (s.pattern && !new RegExp(s.pattern).test(value)) out.push(`${path}: does not match ${s.pattern}`);
  }
  if (typeof value === "number" && s.minimum !== undefined && value < s.minimum) out.push(`${path}: below ${s.minimum}`);
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) out.push(`${path}: fewer than ${s.minItems} items`);
    if (s.items) value.forEach((item, index) => out.push(...walk(s.items, item, `${path}[${index}]`)));
  }
  if (typeOf(value) === "object") {
    for (const key of s.required ?? []) if (!(key in value)) out.push(`${path}: ${key} is missing`);
    for (const [key, item] of Object.entries(value)) {
      if (s.properties?.[key]) out.push(...walk(s.properties[key], item, `${path}.${key}`));
      else if (s.additionalProperties === false) out.push(`${path}: ${key} is not allowed`);
      else if (s.additionalProperties && typeof s.additionalProperties === "object") out.push(...walk(s.additionalProperties, item, `${path}.${key}`));
    }
  }
  if (s.oneOf) {
    const passing = s.oneOf.filter((option) => walk(option, value, path).length === 0).length;
    if (passing !== 1) out.push(`${path}: matches ${passing} of the allowed shapes, want exactly one`);
  }
  if (s.anyOf && !s.anyOf.some((option) => walk(option, value, path).length === 0)) out.push(`${path}: matches none of the allowed shapes`);
  return out;
}
