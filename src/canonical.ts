import { createHash, randomBytes } from "node:crypto";
import type { Json } from "./types.js";

/** Stable JSON: sorted keys, no undefined. Two equal values always serialise the same way. */
export function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export const signature = (name: string, args: unknown): string => sha256(`${name}\n${canonical(args)}`);

export const newId = (prefix: string): string => `${prefix}_${randomBytes(8).toString("hex")}`;

export const toJson = (value: unknown): Json => (value === undefined ? null : (JSON.parse(JSON.stringify(value)) as Json));

export function getPath(value: unknown, path: string): unknown {
  if (path === "" || path === "$") return value;
  return path.split(".").reduce<unknown>((node, key) => {
    if (node === null || typeof node !== "object") return undefined;
    return Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
  }, value);
}

const SECRET_KEY = /^(authorization|password|passwd|secret|client_secret|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|cookie)$/i;
const SECRET_VALUE =
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bwhsec_[A-Za-z0-9]{16,}|\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

/** The same patterns in the text only, for a value whose keys are structure: a schema may have a property called `password`. */
export function redactText<T>(value: T): T {
  if (typeof value === "string") return value.replace(SECRET_VALUE, "[redacted]") as T;
  if (Array.isArray(value)) return value.map(redactText) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactText(v)])) as T;
  return value;
}

/** Credentials never reach a trace, a prompt or a fixture. */
export function redact<T>(value: T): T {
  if (typeof value === "string") return value.replace(SECRET_VALUE, "[redacted]") as T;
  if (Array.isArray(value)) return value.map(redact) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && typeof v === "string" ? "[redacted]" : redact(v)]),
    ) as T;
  }
  return value;
}
