import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { joined, type Span } from "../src/canonical.js";
import { Finder } from "../src/find.js";

/** What the finder has to find, said the slow way: at each place the longest text that fits. */
function slowly(wanted: string[], text: string): Span[] {
  const found: Span[] = [];
  for (let start = 0; start < text.length; start++) {
    const length = Math.max(0, ...wanted.filter((each) => text.startsWith(each, start)).map((each) => each.length));
    if (length) found.push({ start, end: start + length });
  }
  return joined(found);
}

describe("finding many texts in others", () => {
  it("finds what a plain search finds, in texts of few letters where nearly everything overlaps", () => {
    const pick = (letters: string, length: number) => Array.from(randomBytes(length), (byte) => letters[byte % letters.length]).join("");
    for (let round = 0; round < 3000; round++) {
      const head = 1 + (round % 5);
      const letters = round % 2 ? "ab" : "abc\u{e9}\u{1f511}";
      const wanted = Array.from({ length: 1 + (round % 12) }, () => pick(letters, head + randomBytes(1)[0]! % 9));
      const text = pick(letters, 80);
      expect(new Finder(wanted, head).spans(text), JSON.stringify({ wanted, text })).toEqual(slowly(wanted, text));
    }
  });

  it("finds the start of one that was cut, from a length on", () => {
    const finder = new Finder(["abcdefghijklmnop", "abcdefgh-other-one"], 4, { part: 8 });
    expect(finder.spans("it said abcdefghij")).toEqual([{ start: 8, end: 18 }]);
    expect(finder.spans("it said abcdefg")).toEqual([]);
  });

  it("takes too much out and not too little once its budget is spent", () => {
    const finder = new Finder(["secret-1", "secret-2-long"], 8, { budget: 1 });
    expect(finder.spans("a secret-1 b")).toEqual([{ start: 2, end: 10 }]);
    expect(finder.spans("a secret-1 and more words")).toEqual([{ start: 2, end: 15 }]);
  });

  it("does not slow down with their number, their length, or a text made to look like them", () => {
    const same = "a".repeat(4095);
    const cases: [wanted: string[], text: string][] = [
      [Array.from({ length: 200 }, () => randomBytes(3000).toString("base64")), randomBytes(3_000_000).toString("base64")],
      [Array.from({ length: 200 }, (_, n) => `${same}${String.fromCharCode(98 + n)}`), "a".repeat(4_000_000)],
      [Array.from({ length: 4000 }, (_, n) => "a".repeat(8 + n)), "a".repeat(1_000_000)],
    ];
    for (const [wanted, text] of cases) {
      const started = performance.now();
      new Finder(wanted, 8).spans(text);
      expect(performance.now() - started).toBeLessThan(3000);
    }
  });
});
