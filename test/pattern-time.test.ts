import { describe, expect, it } from "vitest";
import { evaluate, globMatch } from "../src/policy.js";
import { validate } from "../src/schema.js";
import type { PolicyRule } from "../src/types.js";

// A tenant writes the pattern and its module chooses the text. Both are matched on the thread that serves
// every tenant, so a match must end: thirty characters hold `^(a+)+$` for seconds, and each one more doubles it.

const BACKTRACKS = "^(a+)+$";
const thirty = `${"a".repeat(30)}!`;

describe("a pattern in a policy", () => {
  const call = (q: string) => ({ tool: "crm.contacts", args: { q }, effect: "read" as const });

  it("denies the call when the pattern does not finish in time, and does not run that pattern again", () => {
    const rules: PolicyRule[] = [{ tool: "crm.contacts", effect: "allow", args: { q: { matches: BACKTRACKS } } }];
    const context = { policy: { rules, defaults: { read: "ask" as const } }, granted: null };
    expect(evaluate(call("aaa"), context).effect).toBe("allow");
    const started = performance.now();
    const slow = evaluate(call(thirty), context);
    expect(slow.effect).toBe("deny");
    expect(slow.reason).toMatch(/takes longer than 100 ms/);
    expect(performance.now() - started).toBeLessThan(2_000);
    const again = performance.now();
    expect(evaluate(call(`a${thirty}`), context).effect).toBe("deny");
    expect(performance.now() - again).toBeLessThan(50);
  });

  it("matches as before when the pattern is quick", () => {
    const rules: PolicyRule[] = [{ tool: "crm.*", effect: "deny", args: { q: { matches: "^/etc/" } } }];
    expect(evaluate(call("/etc/passwd"), { policy: { rules }, granted: null }).effect).toBe("deny");
    expect(evaluate(call("/srv/data"), { policy: { rules }, granted: null }).effect).toBe("allow");
  });
});

describe("a glob", () => {
  it("is matched in time that grows with the name, not with the number of stars", () => {
    const started = performance.now();
    expect(globMatch("a*a*a*a*b", "a".repeat(300))).toBe(false);
    // Checked before the next one: as a regular expression this took a second, and the next would not end.
    expect(performance.now() - started).toBeLessThan(200);
    expect(globMatch(`${"a*".repeat(12)}b`, "a".repeat(5_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(400);
  });

  it("means what it meant", () => {
    const cases: [string, string, boolean][] = [
      ["*", "", true], ["*", "a.b", true], ["a.b", "a.b", true], ["a.b", "axb", false], ["a.b", "a.bc", false],
      ["sheets.*", "sheets.append", true], ["sheets.*", "sheets.", true], ["sheets.*", "sheet.append", false],
      ["*.list", "shop.list", true], ["*.list", "shop.lists", false], ["a*a", "a", false], ["a*a", "aa", true],
      ["a*b*c", "a-b-c", true], ["a*b*c", "acb", false], ["a**b", "ab", true], ["*a*", "xax", true], ["*a*", "xbx", false],
      ["crm.(x)", "crm.(x)", true], ["crm.[a]", "crm.a", false],
      // Any character, a line break included: as a regular expression `.` stopped at one, so a name with one slipped past a deny rule.
      ["a*b", "a\nb", true],
    ];
    for (const [glob, name, expected] of cases) expect(globMatch(glob, name), `${glob} against ${JSON.stringify(name)}`).toBe(expected);
  });
});

describe("a pattern in a JSON Schema", () => {
  it("makes the value invalid when it does not finish in time, and is not run again", () => {
    const schema = { type: "object", properties: { q: { type: "string", pattern: BACKTRACKS } }, required: ["q"] };
    expect(validate(schema, { q: "aaa" })).toBeNull();
    expect(validate(schema, { q: "b" })).toBe(`value.q must match pattern "${BACKTRACKS}"`);
    const started = performance.now();
    expect(validate(schema, { q: thirty })).toMatch(/a pattern in its schema takes longer than 250 ms/);
    expect(performance.now() - started).toBeLessThan(2_000);
    const again = performance.now();
    expect(validate(schema, { q: `a${thirty}` })).toMatch(/takes longer than 250 ms/);
    expect(performance.now() - again).toBeLessThan(50);
  });

  it("checks other schemas as before", () => {
    expect(validate({ type: "object", patternProperties: { "^x-": { type: "number" } } }, { "x-a": "no" })).toBe("value.x-a must be number");
    expect(validate({ type: "string", pattern: "^[a-z]+$" }, "abc")).toBeNull();
    expect(validate({ type: "string" }, 1)).toBe("value must be string");
  });
});
