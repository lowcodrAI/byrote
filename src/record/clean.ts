import { isMark, joined, mapText, MARK, redactText, replaced, schemeOf, secretKey, shapes, UNNAMED, type Span } from "../canonical.js";
import { ByroteError } from "../errors.js";
import { Finder } from "../find.js";
import type { Trace, TraceCall } from "../types.js";

/** Shorter ones, and words, are looked for in a reason or a prompt only: in a recording they would take ordinary text away. */
const SHORTEST = 8;
const LONGEST = 4096;
/** Enough of the start of a secret to know it by, in a text that was cut. */
const PART = 16;

/** A value that cannot be an ordinary word: a password `admin` in one field says nothing about the word in another. */
const telling = (secret: string): boolean =>
  secret.length >= SHORTEST && secret.length <= LONGEST && /[A-Za-z]/.test(secret) && /[^A-Za-z\s]/.test(secret);

const wordlike = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}]/u.test(char);

export interface Hiding {
  /** For a text that nothing is replayed from, a reason or a prompt: also short secrets, words, and the start of one. */
  all?: boolean;
  /** `[redacted]` for every one, where the letters of a recording would mean nothing. */
  unnamed?: boolean;
}

/**
 * Takes the secrets out of values that belong together: a recording, a run's journal. It is given all of them first,
 * because a secret is known by the field it is in, and another field may quote it, in an earlier call or a later one.
 *
 * Each secret gets a letter of its own, the same wherever it stands: with one mark for all, verification could not
 * tell a script that sends the wrong one. A mark that is there already, whoever wrote it, stays as it is, and its
 * letter goes to no secret. So cleaning twice changes nothing, and a tool cannot pass a text off as a secret.
 */
export class Cleaner {
  private readonly secrets = new Set<string>();
  private readonly taken = new Set<string>();
  private readonly names = new Map<string, string>();
  /** A secret as it stands inside a text that is JSON, and the secret. */
  private readonly escaped = new Map<string, string>();
  private readonly quoted: Finder;
  private thorough: { finders: Finder[]; short: Set<string> } | null = null;
  private next = 0;

  constructor(...values: unknown[]) {
    eachText(values, (text, key) => {
      if (text.includes("[redacted ")) for (const [, letter] of text.matchAll(MARK)) if (letter) this.taken.add(letter);
      if (secretKey(key) && text !== "" && !isMark(text)) this.secrets.add(text.slice(schemeOf(text).length));
    });
    this.quoted = new Finder(this.spelled([...this.secrets].filter(telling)), SHORTEST);
  }

  clean<T>(value: T, how: Hiding = {}, key?: string): T {
    return mapText(value, (text, field) => {
      if (secretKey(field)) {
        if (text === "" || isMark(text)) return text;
        const scheme = schemeOf(text);
        return scheme + this.mark(text.slice(scheme.length), how);
      }
      const by = (secret: string): string => this.mark(secret, how);
      const quoted = how.all ? this.everywhere(text) : this.quoted.spans(text);
      const out = replaced(text, outsideMarks(text, joined([...shapes(text), ...quoted])), by);
      // A credential right behind one that was quoted is a word of its own only now.
      return quoted.length ? replaced(out, shapes(out), by) : out;
    }, key);
  }

  /** Only what the recording holds is cleaned, not what it calls things: verification and the types need the real names. */
  recording<T extends Trace>(trace: T, how: Hiding = {}): T {
    const clean = (value: unknown, key: string): unknown => this.clean(value, how, key);
    return fields(trace, ["id", "name", "tools"], (value, key) =>
      key === "source" || key === "model" ? redactText(value)
        : key === "calls" ? (value as TraceCall[]).map((call) => fields(call, ["tool", "effect"], clean))
          : key === "run" && value ? fields(value, ["id", "completedBy"], clean)
            : clean(value, key));
  }

  private mark(secret: string, how: Hiding): string {
    if (how.unnamed) return UNNAMED;
    // A secret of its own first: it can read like another one written as JSON.
    const known = this.secrets.has(secret) ? secret : this.escaped.get(secret) ?? secret;
    let name = this.names.get(known);
    if (name === undefined) {
      while (this.taken.has(letters(this.next))) this.next++;
      name = letters(this.next++);
      this.names.set(known, name);
    }
    return `[redacted ${name}]`;
  }

  private spelled(secrets: string[]): string[] {
    return secrets.flatMap((secret) => {
      const inJson = JSON.stringify(secret).slice(1, -1);
      if (inJson === secret) return [secret];
      this.escaped.set(inJson, secret);
      return [secret, inJson];
    });
  }

  /** Every secret known by its field, however short. One of three characters or less has to stand on its own. */
  private everywhere(text: string): Span[] {
    if (!this.thorough) {
      const all = this.spelled([...this.secrets]);
      this.thorough = {
        finders: [new Finder(all.filter((each) => each.length >= 8), 8, { part: PART }), new Finder(all.filter((each) => each.length >= 4 && each.length < 8), 4)],
        short: new Set(all.filter((each) => each.length < 4)),
      };
    }
    const { finders, short } = this.thorough;
    const found = finders.flatMap((finder) => finder.spans(text));
    if (short.size) {
      for (let start = 0; start < text.length; start++) {
        if (wordlike(text[start - 1]) && wordlike(text[start])) continue;
        for (let end = Math.min(start + 3, text.length); end > start; end--) {
          if (short.has(text.slice(start, end)) && !(wordlike(text[end - 1]) && wordlike(text[end]))) found.push({ start, end });
        }
      }
    }
    return found;
  }
}

/**
 * A recording with a mark at each of its secrets. Whoever makes one builds it with what the calls held and has it
 * cleaned once, as a whole; the store does so too with each one it takes or gives, which changes nothing in a clean
 * one and covers those that 0.4.0 stored. The tools stay as their server sent them: a version is pinned to their schemas.
 * `others`: values that are not in the recording, but whose secrets it may quote.
 */
export const cleanRecording = <T extends Trace>(trace: T, ...others: unknown[]): T => orElse(() => cleanerOf(trace, ...others).recording(trace), () => {
  throw new ByroteError("STATE", "the secrets of this recording could not be taken out, so it is neither stored nor shown");
});

export function cleanerOf({ tools: _tools, ...rest }: Trace, ...others: unknown[]): Cleaner {
  return new Cleaner(rest, ...others);
}

/**
 * `work`, or `instead` when it fails. What goes wrong while a secret is taken out must not stop the run, the draft or
 * the repair that it is for, and must not be passed on: its words may hold the secret.
 */
export function orElse<T>(work: () => T, instead: () => T): T {
  try {
    return work();
  } catch {
    return instead();
  }
}

export const UNSAID = "byrote could not copy the reason without the secrets it may quote";

/** What an error says, for a place that outlives the data it quotes, without the secrets that are in that data. */
export const reasonWithout = (message: string, ...data: unknown[]): string =>
  orElse(() => new Cleaner(...data).clean(message, { all: true, unnamed: true }), () => UNSAID);

/** Without the parts that stand in a mark: a password `redacted` is not to break the marks of the others. */
function outsideMarks(text: string, spans: Span[]): Span[] {
  if (!spans.length || !text.includes(UNNAMED.slice(0, -1))) return spans;
  const marks = Array.from(text.matchAll(MARK), (match) => ({ start: match.index, end: match.index + match[0].length }));
  let i = 0;
  return spans.filter(({ start, end }) => {
    while (i < marks.length && marks[i]!.end < end) i++;
    return !(i < marks.length && marks[i]!.start <= start);
  });
}

/** The object with `change` applied to its fields, but for those that name something. */
export const fields = <T extends object>(of: T, names: readonly string[], change: (value: unknown, key: string) => unknown): T =>
  Object.fromEntries(Object.entries(of).map(([key, value]) => [key, names.includes(key) ? value : change(value, key)])) as T;

/** Every text in the values with the key it is under. A list and not a recursion: nothing is too deep for it. */
function eachText(values: unknown[], visit: (text: string, key?: string) => void): void {
  const left: [value: unknown, key?: string][] = [[values]];
  for (let next = left.pop(); next; next = left.pop()) {
    const [value, key] = next;
    if (typeof value === "string") visit(value, key);
    else if (Array.isArray(value)) for (const item of value) left.push([item]);
    else if (value !== null && typeof value === "object") for (const [name, item] of Object.entries(value)) left.push([item, name]);
  }
}

/** A to Z, then AA. Not a number: verification changes the numbers of a recording, and compares those in its prose. */
export const letters = (n: number): string => (n < 26 ? "" : letters(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));
