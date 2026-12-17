// Writes sdk/python/src/byrote/types.py from protocol/v1/schemas, so the Python SDK follows the spec.
// node protocol/v1/gen/python.mjs [--check]
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "schemas");
const OUT = join(import.meta.dirname, "..", "..", "..", "sdk", "python", "src", "byrote", "types.py");
const pascal = (name) => name.replace(/(^|[-.])(\w)/g, (_, __, c) => c.toUpperCase()).replace(/Reply$/, "Reply");
const load = (file) => JSON.parse(readFileSync(join(DIR, file), "utf8"));

function py(s) {
  if (!s || Object.keys(s).length === 0) return "Any";
  if (s.$ref) return `"${pascal(s.$ref.replace(/\.json$/, ""))}"`;
  if (s.const !== undefined) return `Literal[${JSON.stringify(s.const)}]`;
  if (s.enum) {
    const values = s.enum.filter((v) => v !== null).map((v) => JSON.stringify(v)).join(", ");
    return s.enum.includes(null) ? `Optional[Literal[${values}]]` : `Literal[${values}]`;
  }
  if (s.oneOf || s.anyOf) {
    const options = s.oneOf ?? s.anyOf;
    const real = options.filter((option) => option.type !== "null");
    const one = real.length === 1 ? py(real[0]) : `Union[${real.map(py).join(", ")}]`;
    return real.length < options.length ? `Optional[${one}]` : one;
  }
  const types = Array.isArray(s.type) ? s.type : [s.type];
  const base = types.filter((t) => t !== "null").map((t) => {
    if (t === "string") return "str";
    if (t === "integer") return "int";
    if (t === "number") return "float";
    if (t === "boolean") return "bool";
    if (t === "array") return `List[${py(s.items)}]`;
    if (t === "object") return s.additionalProperties && typeof s.additionalProperties === "object" ? `Dict[str, ${py(s.additionalProperties)}]` : "Dict[str, Any]";
    return "Any";
  });
  const one = base.length === 1 ? base[0] : `Union[${base.join(", ")}]`;
  return types.includes("null") ? `Optional[${one}]` : one;
}

const lines = [
  '"""Types for the byrote v1 protocol, generated from protocol/v1/schemas by protocol/v1/gen/python.mjs. Do not edit."""',
  "",
  "from __future__ import annotations",
  "",
  "from typing import Any, Dict, List, Literal, Optional, TypedDict, Union",
  "",
];
const unions = [];
for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()) {
  const s = load(file);
  const name = pascal(file.replace(/\.json$/, ""));
  if (s.type === "object" && s.properties) {
    const required = new Set(s.required ?? []);
    lines.push("", "", `class ${name}(TypedDict, total=False):`, `    """${(s.description ?? s.title).replace(/"""/g, "'")}`, "", `    Required: ${[...required].join(", ") || "none"}.`, `    """`, "");
    const inline = [];
    for (const [key, prop] of Object.entries(s.properties)) {
      if (prop.type === "object" && prop.properties) {
        const sub = `${name}${pascal(key)}`;
        inline.push([sub, prop]);
        lines.push(`    ${key}: ${prop.type === "object" ? `"${sub}"` : py(prop)}`);
      } else lines.push(`    ${key}: ${py(prop)}`);
    }
    for (const [sub, prop] of inline) {
      lines.push("", "", `class ${sub}(TypedDict, total=False):`);
      for (const [key, inner] of Object.entries(prop.properties)) lines.push(`    ${key}: ${py(inner)}`);
    }
  } else unions.push([name, s]);
}
for (const [name, s] of unions) {
  if (s.oneOf) {
    const parts = s.oneOf.map((option, index) => {
      const part = `${name}${index + 1}`;
      lines.push("", "", `class ${part}(TypedDict, total=False):`);
      for (const [key, prop] of Object.entries(option.properties ?? {})) lines.push(`    ${key}: ${py(prop)}`);
      return part;
    });
    lines.push("", "", `${name} = Union[${parts.map((p) => `"${p}"`).join(", ")}]`, `"""${s.description ?? s.title}"""`);
  }
}
const text = lines.join("\n").replace(/\n{3,}/g, "\n\n\n") + "\n";
if (process.argv.includes("--check")) {
  const current = readFileSync(OUT, "utf8");
  if (current !== text) {
    console.error("sdk/python/src/byrote/types.py is out of date: run node protocol/v1/gen/python.mjs");
    process.exit(1);
  }
} else writeFileSync(OUT, text);
