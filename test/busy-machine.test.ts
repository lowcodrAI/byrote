import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { IDENTIFIER } from "ajv/dist/compile/codegen/code.js";
import { describe, expect, it } from "vitest";
import { evaluate } from "../src/policy.js";
import { validate } from "../src/schema.js";
import { OutOfTime, timed } from "../src/timed.js";
import type { JsonSchema, PolicyRule } from "../src/types.js";
import { processorMs } from "./helpers.js";

// Other programs had the processor, and a check that needs 3 ms of it did not get them in 250 ms on the clock. The
// run failed, and the tool was said to have changed. Loading the machine for real would make these tests a matter of
// luck, so here the thread sleeps in the middle of the check: the clock runs and no processor time is used, which is
// all that a busy machine does to it. More load on top of that changes nothing.

const asleep = new Int32Array(new SharedArrayBuffer(4));
const sleep = (): void => void Atomics.wait(asleep, 0, 0, 10_000);

/** Runs `work`, which falls asleep the first `times` times it tries this regular expression. */
function starved<T>(regex: RegExp, times: number, work: () => T): T {
  const { test } = RegExp.prototype;
  RegExp.prototype.test = function (text) {
    if (this.source === regex.source && times-- > 0) sleep();
    return test.call(this, text);
  };
  try {
    return work();
  } finally {
    RegExp.prototype.test = test;
  }
}

const WORD = /^[a-z]+$/;
const BUSY = "value could not be checked: other programs kept the processor too busy";

describe("a time limit on a busy machine", () => {
  it("does not count the time the work waited for the processor", () => {
    let turns = 0;
    const answer = timed(100, () => {
      if (++turns < 3) sleep();
      return "done";
    });
    expect(answer).toBe("done");
    expect(turns).toBeGreaterThanOrEqual(3);
  });

  it("ends all the same when the processor never comes, and says that the work is not to blame", () => {
    const started = performance.now();
    let error: unknown;
    try {
      timed(100, sleep);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(OutOfTime);
    expect((error as OutOfTime).starved).toBe(true);
    // Turns of 100, 200, 400 and 800 ms. The rest of the bound is for a machine that is busy.
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("starts its own work over, not that of a time limit inside it", () => {
    let naps = 1;
    const answer = timed(100, () => {
      // Its own limit is far away: it is the outer one that cuts it off.
      timed(10_000, () => {
        if (naps-- > 0) sleep();
        return "inner";
      });
      return "outer";
    });
    expect(answer).toBe("outer");
  });

  it("counts what the process does on its other threads, where the garbage collector works", async () => {
    // On one core the collector takes the processor from the thread whose work filled the memory. That thread then
    // looks as if other programs kept it waiting. Here it sleeps, and other threads of the process are at work.
    const others = Array.from({ length: 4 }, () => new Worker("for (;;);", { eval: true }));
    try {
      await Promise.all(others.map((worker) => once(worker, "online")));
      let error: unknown;
      try {
        timed(100, sleep);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(OutOfTime);
      expect((error as OutOfTime).starved).toBe(false);
    } finally {
      await Promise.all(others.map((worker) => worker.terminate()));
    }
  });

  it("stops work that uses its time, and does not start it again", () => {
    let turns = 0;
    let error: unknown;
    const used = processorMs(() => {
      try {
        timed(100, () => {
          turns++;
          for (;;);
        });
      } catch (thrown) {
        error = thrown;
      }
    });
    expect(error).toBeInstanceOf(OutOfTime);
    expect((error as OutOfTime).starved).toBe(false);
    // One turn when it had the processor to itself. However the load moves, no more than its turns add up to.
    expect(used).toBeLessThan(turns === 1 ? 300 : 1_700);
  });
});

describe("a JSON Schema on a busy machine", () => {
  const rows: JsonSchema = {
    type: "array",
    items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, cents: { type: "number" }, at: { type: "string" }, paid: { type: "boolean" } }, required: ["id", "name", "cents", "at", "paid"] },
  };
  // Tried on each property's name, but only while a schema is being prepared. The first schema of a process also
  // prepares the validator itself, which has no time limit.
  const PREPARING = IDENTIFIER;
  validate({}, null);
  const row = { id: "a", name: "Ada", cents: 1200, at: "2026-12-28", paid: true };

  it("is prepared, and still finds what is wrong", () => {
    const schema = structuredClone(rows);
    expect(starved(PREPARING, 1, () => validate(schema, [row]))).toBeNull();
    expect(validate(schema, [{ ...row, cents: "1200" }])).toBe("value[].cents must be number");
  });

  it("is checked, and still finds what is wrong", () => {
    const schema: JsonSchema = { type: "string", pattern: WORD.source };
    expect(validate(schema, "abc")).toBeNull();
    expect(starved(WORD, 1, () => validate(schema, "abc"))).toBeNull();
    expect(starved(WORD, 1, () => validate(schema, "ABC"))).toBe('value must match pattern "^[a-z]+$"');
  });

  it("is not blamed when the processor never comes: the next check runs as if nothing had happened", () => {
    const schema = structuredClone(rows);
    expect(starved(PREPARING, 4, () => validate(schema, [row]))).toBe(BUSY);
    expect(validate(schema, [row])).toBeNull();
    const patterned: JsonSchema = { type: "string", pattern: WORD.source };
    expect(validate(patterned, "abc")).toBeNull();
    expect(starved(WORD, 4, () => validate(patterned, "abc"))).toBe(BUSY);
    expect(validate(patterned, "abc")).toBeNull();
  });

  it("judges the value as it came, not with the defaults of a check that was cut off", () => {
    // `not` is read before the default beside it is filled in, so it refuses an `a` that was given and no other.
    const schema: JsonSchema = { type: "object", not: { required: ["a"] }, properties: { a: { default: 1 }, b: { type: "string", pattern: "^x" }, c: { type: "object", properties: { d: { default: 2 } } } } };
    expect(validate(schema, { a: 1 })).toBe("value must NOT be valid");
    const value = { b: "x", c: {} };
    expect(starved(/^x/, 1, () => validate(schema, value))).toBeNull();
    expect(value).toEqual({ a: 1, b: "x", c: { d: 2 } });
  });
});

describe("a pattern in a policy on a busy machine", () => {
  const rules: PolicyRule[] = [{ tool: "crm.contacts", effect: "allow", args: { q: { matches: WORD.source } } }];
  const context = { policy: { rules, defaults: { read: "ask" as const } }, granted: null };
  const call = { tool: "crm.contacts", args: { q: "ada" }, effect: "read" as const };

  it("is matched", () => {
    expect(starved(WORD, 1, () => evaluate(call, context)).effect).toBe("allow");
  });

  it("denies the call when the processor never comes, and is tried again for the next one", () => {
    expect(starved(WORD, 4, () => evaluate(call, context))).toEqual({ effect: "deny", reason: 'other programs kept the processor too busy to try the pattern "^[a-z]+$" on this argument' });
    expect(evaluate(call, context).effect).toBe("allow");
  });
});
