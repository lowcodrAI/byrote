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

/** What stands where a secret was: `[redacted]`, or in a recording `[redacted A]`, one letter for each secret. */
export const MARK = /\[redacted(?: ([A-Z]+))?\]/g;
const isMark = (text: string): boolean => /^\[redacted(?: [A-Z]+)?\]$/.test(text);

/** The value with `change` applied to every text in it. The key comes along: a field may be secret for its name. */
export function mapText<T>(value: T, change: (text: string, key?: string) => string, key?: string): T {
  if (typeof value === "string") return change(value, key) as T;
  if (Array.isArray(value)) return value.map((item) => mapText(item, change)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapText(v, change, k)])) as T;
  return value;
}

const byShape = (text: string, name: (secret: string) => string): string => text.replace(SECRET_VALUE, name);
const byKeyOrShape = (name: (secret: string) => string) => (text: string, key?: string): string =>
  key !== undefined && SECRET_KEY.test(key) ? (isMark(text) ? text : name(text)) : byShape(text, name);
const unnamed = (): string => "[redacted]";

/** The same patterns in the text only, for a value whose keys are structure: a schema may have a property called `password`. */
export const redactText = <T>(value: T): T => mapText(value, (text) => byShape(text, unnamed));

/** Credentials never reach a trace, a prompt or a fixture. */
export const redact = <T>(value: T): T => mapText(value, byKeyOrShape(unnamed));

/**
 * `redact` for the parts of one recording. The same secret gets the same letter in all of them and another secret
 * another one: with a single mark for all, verification could not tell a script that sends the wrong secret.
 * `holds` is what was redacted before: its letters are taken. A recording that arrives in parts, over more than one
 * process, keeps `named` between them: the letter of each secret, under what `idOf` makes of it.
 */
export function redactor(holds: unknown = null, named: Record<string, string> = {}, idOf = (secret: string): string => secret): <T>(value: T) => T {
  const taken = new Set([...Object.values(named), ...Array.from((JSON.stringify(holds) ?? "").matchAll(MARK), ([, letter]) => letter)]);
  const known = new Map(Object.entries(named));
  let next = 0;
  const name = (secret: string): string => {
    const id = idOf(secret);
    let letter = known.get(id);
    if (letter === undefined) {
      while (taken.has(letters(next))) next++;
      letter = letters(next++);
      known.set(id, letter);
      named[id] = letter;
    }
    return `[redacted ${letter}]`;
  };
  return (value) => mapText(value, byKeyOrShape(name));
}

/** A to Z, then AA. Not a number: verification changes the numbers of a recording, and compares those in its prose. */
export const letters = (n: number): string => (n < 26 ? "" : letters(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));

/** The first secret field that holds a mark, or null. The mark is not the secret, so a call that has one is wrong. */
export function markedSecret(value: Json, path = ""): { path: string; mark: string } | null {
  if (value === null || typeof value !== "object") return null;
  for (const [key, item] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    if (typeof item === "string" && SECRET_KEY.test(key) && isMark(item)) return { path: at, mark: item };
    const inside = markedSecret(item as Json, at);
    if (inside) return inside;
  }
  return null;
}
