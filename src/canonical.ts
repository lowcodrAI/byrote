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
/** What goes before a credential in a header. It is no secret, and a script writes it itself. */
const SCHEME = "(?:Bearer|Basic|Token)\\s+";
const ONE_MARK = new RegExp(`^(?:${SCHEME})?${MARK.source}$`, "i");
const LEADING_SCHEME = new RegExp(`^${SCHEME}(?=\\S)`, "i");
const isMark = (text: string): boolean => ONE_MARK.test(text);

/** The value with `change` applied to every text in it. The key comes along: a field may be secret for its name. */
export function mapText<T>(value: T, change: (text: string, key?: string) => string, key?: string): T {
  if (typeof value === "string") return change(value, key) as T;
  if (Array.isArray(value)) return value.map((item) => mapText(item, change)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapText(v, change, k)])) as T;
  return value;
}

const unnamed = (): string => "[redacted]";
const secretKey = (key: string | undefined): boolean => key !== undefined && SECRET_KEY.test(key);

/** The same patterns in the text only, for a value whose keys are structure: a schema may have a property called `password`. */
export const redactText = <T>(value: T): T => mapText(value, (text) => text.replace(SECRET_VALUE, unnamed));

/** Credentials never reach a trace, a prompt or a fixture. */
export const redact = <T>(value: T): T => mapText(value, (text, key) => (secretKey(key) ? (isMark(text) ? text : unnamed()) : text.replace(SECRET_VALUE, unnamed)));

export interface Redactor {
  /** For what a tool, an agent or a person gave. A mark in it is not byrote's, so it gets a letter of its own, as a secret does. */
  raw<T>(value: T): T;
  /** For what byrote stored or exported: its marks stay as they are, and no other secret gets their letters. */
  stored<T>(value: T): T;
}

const RAW = new RegExp(`${SECRET_VALUE.source}|${MARK.source}`, "g");
/** Looked for in every text of a recording. More of them would cost too much, on the thread that serves every tenant. */
const MOST_KNOWN = 64;
/** A value that cannot be an ordinary word: a password `admin` in one field says nothing about the word in another. */
const telling = (secret: string): boolean => secret.length >= 8 && /[A-Za-z]/.test(secret) && /[^A-Za-z\s]/.test(secret) && !secret.includes("[redacted");

/**
 * `redact` for one recording. The same secret gets the same letter in all of it and another secret another one: with
 * a single mark for all, verification could not tell a script that sends the wrong secret. A secret known from its
 * field or its shape is also taken out of the texts that quote it. Give it the parts in any order, then the whole
 * once more through `stored`, for a text that came before its secret was known.
 *
 * A recording that arrives in parts, over more than one process, keeps `named` between them: the letter of each
 * secret, under what `idOf` makes of it.
 */
export function redactor(named: Record<string, string> = {}, idOf = (secret: string): string => secret): Redactor {
  const names = new Map(Object.entries(named));
  const taken = new Set(names.values());
  const met = new Set<string>();
  let known: string[] = [];
  let quoted: RegExp | null = null;
  let next = 0;
  const nameOf = (secret: string): string => {
    const id = idOf(secret);
    let letter = names.get(id);
    if (letter === undefined) {
      while (taken.has(letters(next))) next++;
      letter = letters(next++);
      names.set(id, letter);
      named[id] = letter;
    }
    if (known.length < MOST_KNOWN && !met.has(secret) && telling(secret)) {
      met.add(secret);
      // The longest first: one secret may be the start of another.
      known = [...known, secret].sort((a, b) => b.length - a.length);
      quoted = new RegExp(known.map((text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join("|"), "g");
    }
    return `[redacted ${letter}]`;
  };
  const mark = (secret: string): string => {
    if (secret === "") return "";
    const scheme = LEADING_SCHEME.exec(secret)?.[0] ?? "";
    return scheme + nameOf(secret.slice(scheme.length));
  };
  const quotes = <T>(value: T): T => (quoted ? mapText(value, (text) => text.replace(quoted!, nameOf)) : value);
  return {
    raw: (value) => quotes(mapText(value, (text, key) => (secretKey(key) ? mark(text) : text.replace(RAW, mark)))),
    stored: (value) => {
      for (const [, letter] of (JSON.stringify(value) ?? "").matchAll(MARK)) if (letter) taken.add(letter);
      return quotes(mapText(value, (text, key) => (secretKey(key) ? (isMark(text) ? text : mark(text)) : text.replace(SECRET_VALUE, mark))));
    },
  };
}

/** A to Z, then AA. Not a number: verification changes the numbers of a recording, and compares those in its prose. */
export const letters = (n: number): string => (n < 26 ? "" : letters(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));

/** Names that sound like a secret. More than are taken out of a recording: `page_token` is one, and refusing a mark there costs nothing. */
const SECRET_LIKE = /passw|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|credential/i;
/** A mark with at most a word before it, as in `Bearer [redacted A]`. A sentence that mentions a mark is text. */
const MARK_ALONE = new RegExp(`^\\s*(?:\\S+\\s+)?\\S*?${MARK.source}\\S*\\s*$`);

/** The first field with a secret's name that holds a mark, or null. The mark is not the secret, so a call that has one is wrong. */
export function markedSecret(value: Json, path = "", secret = false): { path: string; mark: string } | null {
  if (typeof value === "string") return secret && value.length < 1000 && MARK_ALONE.test(value) ? { path, mark: value } : null;
  if (value === null || typeof value !== "object") return null;
  for (const [key, item] of Object.entries(value)) {
    const found = markedSecret(item as Json, path ? `${path}.${key}` : key, secret || SECRET_LIKE.test(key));
    if (found) return found;
  }
  return null;
}
