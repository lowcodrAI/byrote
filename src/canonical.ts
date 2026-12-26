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

/** Deeper than any tool answers, and far from where reading a value runs out of stack. */
export const DEEPEST = 200;

const SECRET_KEY = /^(authorization|password|passwd|secret|client_secret|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|cookie)$/i;
const SECRET_VALUE =
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bwhsec_[A-Za-z0-9]{16,}|\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g;
const KEY_BEGINS = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const KEY_ENDS = /-----END [A-Z ]*PRIVATE KEY-----/g;

/** What stands where a secret was: `[redacted]`, or in a recording `[redacted A]`, one letter for each secret. */
export const MARK = /\[redacted(?: ([A-Z]+))?\]/g;
export const UNNAMED = "[redacted]";
/** What goes before a credential in a header. It is no secret, and a script writes it itself. */
const SCHEME = "(?:Bearer|Basic|Token)\\s+";
const ONE_MARK = new RegExp(`^(?:${SCHEME})?${MARK.source}$`, "i");
const LEADING_SCHEME = new RegExp(`^${SCHEME}(?=\\S)`, "i");

export const isMark = (text: string): boolean => ONE_MARK.test(text);
export const schemeOf = (credential: string): string => LEADING_SCHEME.exec(credential)?.[0] ?? "";
export const secretKey = (key: string | undefined): boolean => key !== undefined && SECRET_KEY.test(key);

/** A part of a text, from `start` up to `end`. */
export interface Span {
  start: number;
  end: number;
}

/** The parts of a text that look like a credential. `Bearer` is not part of one, nor is the full stop that ends its sentence. */
export function shapes(text: string): Span[] {
  const found: Span[] = [];
  for (const match of text.matchAll(SECRET_VALUE)) {
    const scheme = match[1] ?? "";
    let end = match.index + match[0].length;
    while (scheme && text[end - 1] === ".") end--;
    found.push({ start: match.index + scheme.length, end });
  }
  // Not one pattern with the others: from each of many beginnings without an end it would read to the end of the text.
  let after = 0;
  for (const begins of text.matchAll(KEY_BEGINS)) {
    if (begins.index < after) continue;
    KEY_ENDS.lastIndex = begins.index + begins[0].length;
    const ends = KEY_ENDS.exec(text);
    if (!ends) break;
    after = ends.index + ends[0].length;
    found.push({ start: begins.index, end: after });
  }
  return joined(found);
}

/** In order, with those that overlap made one: no end of a secret stays because another one began in it. */
export function joined(spans: Span[]): Span[] {
  const whole: Span[] = [];
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    const last = whole.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else whole.push({ start, end });
  }
  return whole;
}

/** The text with something else in place of each of these parts. They are in order and do not overlap. */
export function replaced(text: string, spans: Span[], by: (part: string) => string): string {
  let out = "";
  let at = 0;
  for (const { start, end } of spans) {
    out += text.slice(at, start) + by(text.slice(start, end));
    at = end;
  }
  return at === 0 ? text : out + text.slice(at);
}

/**
 * The value with `change` applied to every text in it. The key comes along: a field may be secret for its name.
 * What is nested too deep to read is a mark in the copy, whatever it holds.
 */
export function mapText<T>(value: T, change: (text: string, key?: string) => string, key?: string, depth = 0): T {
  if (typeof value === "string") return change(value, key) as T;
  if (value === null || typeof value !== "object") return value;
  if (depth > DEEPEST) return UNNAMED as T;
  if (Array.isArray(value)) return value.map((item) => mapText(item, change, undefined, depth + 1)) as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapText(v, change, k, depth + 1)])) as T;
}

const withoutShapes = (text: string): string => replaced(text, shapes(text), () => UNNAMED);

/** Credential shapes in the text only, for a value whose keys are structure: a schema may have a property called `password`. */
export const redactText = <T>(value: T): T => mapText(value, withoutShapes);

/** One value on its own, for whoever watches or asks. A recording is cleaned as a whole, by `cleanRecording`. */
export const redact = <T>(value: T): T => mapText(value, (text, key) => (secretKey(key) ? (isMark(text) ? text : UNNAMED) : withoutShapes(text)));

/** Names that sound like a secret: more than are taken out of a recording. */
const SECRET_LIKE = /passw|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|credential/i;
/** A mark with at most a word before it, as in `Bearer [redacted A]`. A sentence that mentions a mark is text. */
const MARK_ALONE = new RegExp(`^\\s*(?:\\S+\\s+)?\\S*?${MARK.source}\\S*\\s*$`);

/**
 * The first field with a secret's name that holds a mark, or null. The mark is not the secret, so a call that sends
 * one there is most likely wrong. Not always: a workflow that copies a value its source had masked is stopped too.
 */
export function markedSecret(value: Json, path = "", secret = false): { path: string; mark: string } | null {
  if (typeof value === "string") return secret && value.length < 1000 && MARK_ALONE.test(value) ? { path, mark: value } : null;
  if (value === null || typeof value !== "object") return null;
  for (const [key, item] of Object.entries(value)) {
    const found = markedSecret(item as Json, path ? `${path}.${key}` : key, secret || SECRET_LIKE.test(key));
    if (found) return found;
  }
  return null;
}
