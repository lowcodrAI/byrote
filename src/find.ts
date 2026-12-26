import { randomInt } from "node:crypto";
import type { Span } from "./canonical.js";

/** What a place in a text costs to compare is bounded, and so is how often it is done: about a tenth of a second in all. */
const BUDGET = 250_000;
/** Not known to whoever wrote the texts, so they cannot be made to look alike to the first check. */
const BASE = randomInt(1 << 28) * 8 + 5;

/** The wanted texts that begin alike, in order, and for each the longest other one that it begins with. */
interface Alike {
  texts: string[];
  within: number[];
}

/**
 * Finds many texts in others by plain comparison. A regular expression made of them would be shorter to write: made of
 * long secrets it takes V8 half a minute to build, or fails with an error that quotes them.
 *
 * A text is read once, however many are looked for. Something is compared only where its next `head` characters begin
 * one of them. When the budget for that is spent, what stands at such a place counts as found, as far as the longest
 * one would reach: too much is taken out then, never too little.
 */
export class Finder {
  private readonly alike = new Map<string, Alike>();
  /** One bit for each hash that a beginning has. Nearly every place in a text ends here. */
  private readonly bits: Uint8Array;
  private readonly shift: number;
  private readonly out: number;
  private longest = 0;
  private spent = 0;

  /**
   * `head`: no wanted text is shorter. `part`: the start of a wanted text counts from this many characters on, for a
   * text that may have been cut.
   */
  constructor(wanted: Iterable<string>, private readonly head: number, private readonly options: { part?: number; budget?: number } = {}) {
    for (const text of new Set(wanted)) {
      const key = text.slice(0, head);
      const same = this.alike.get(key);
      if (same) same.texts.push(text);
      else this.alike.set(key, { texts: [text], within: [] });
      this.longest = Math.max(this.longest, text.length);
    }
    const size = Math.min(22, Math.max(10, Math.ceil(Math.log2(this.alike.size * 16 + 1))));
    this.bits = new Uint8Array(1 << (size - 3));
    this.shift = 32 - size;
    let out = 1;
    for (let i = 0; i < head; i++) out = Math.imul(out, BASE);
    this.out = out;
    for (const [key, same] of this.alike) {
      let hash = 0;
      for (let i = 0; i < head; i++) hash = (Math.imul(hash, BASE) + key.charCodeAt(i)) | 0;
      const slot = this.slot(hash);
      this.bits[slot >>> 3]! |= 1 << (slot & 7);
      same.texts.sort((a, b) => (a < b ? -1 : 1));
      same.texts.forEach((text, i) => {
        let before = i - 1;
        while (before >= 0 && !text.startsWith(same.texts[before]!)) before = same.within[before]!;
        same.within.push(before);
      });
    }
  }

  /** Where they are, in order. Those that overlap are one. */
  spans(text: string): Span[] {
    const found: Span[] = [];
    if (this.longest === 0) return found;
    const { head, bits, out } = this;
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = (Math.imul(hash, BASE) + text.charCodeAt(i)) | 0;
      if (i >= head) hash = (hash - Math.imul(text.charCodeAt(i - head), out)) | 0;
      if (i < head - 1) continue;
      const slot = this.slot(hash);
      if ((bits[slot >>> 3]! & (1 << (slot & 7))) === 0) continue;
      const start = i - head + 1;
      const same = this.alike.get(text.slice(start, i + 1));
      const length = same ? this.measure(same, text, start) : 0;
      if (length === 0) continue;
      const last = found.at(-1);
      if (last && start < last.end) last.end = Math.max(last.end, start + length);
      else found.push({ start, end: start + length });
    }
    return found;
  }

  private slot(hash: number): number {
    return Math.imul(hash ^ (hash >>> 15), 0x9e3779b1) >>> this.shift;
  }

  /** How many characters from `start` on are one of the wanted texts, the longest that fits. */
  private measure({ texts, within }: Alike, text: string, start: number): number {
    const rest = text.slice(start, start + this.longest);
    this.spent += 1 + (rest.length >> 8);
    if (this.spent > (this.options.budget ?? BUDGET)) return rest.length;
    let next = 0;
    for (let end = texts.length; next < end;) {
      const middle = (next + end) >> 1;
      if (texts[middle]! <= rest) next = middle + 1;
      else end = middle;
    }
    // The one before in order shares as much with the text as any that fits: those that fit are it and what it begins with.
    let i = next - 1;
    const shared = i < 0 ? 0 : alikeFor(texts[i]!, rest);
    const { part } = this.options;
    if (part !== undefined) {
      const most = Math.max(shared, next < texts.length ? alikeFor(texts[next]!, rest) : 0);
      if (most >= part) return most;
    }
    while (i >= 0 && texts[i]!.length > shared) i = within[i]!;
    return i < 0 ? 0 : texts[i]!.length;
  }
}

/** How many characters two texts have in common before they differ. */
function alikeFor(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let i = 0;
  while (i < most && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}
