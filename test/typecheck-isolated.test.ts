import { describe, expect, it } from "vitest";
import { toolTypes } from "../src/compile/bundle.js";
import { buildIsolated, CHECK_LIMITS } from "../src/compile/isolated.js";

// A model writes the module and a tenant chooses the model. Its types are checked where they can exhaust
// one process's memory without taking the server's.

const HEAD = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;\n`;
const RUN = `export default async function run(input: InputOf<typeof inputSchema>, {}: WorkflowContext) { return { ok: true }; }\n`;
const TYPES = toolTypes([]);

describe("the type-check of a module, in a process of its own", () => {
  it("builds a plain module", async () => {
    const built = await buildIsolated(HEAD + RUN, TYPES);
    expect(built.problems).toEqual([]);
    expect(built.module?.js).toContain("ok: true");
    expect(built.module?.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
  });

  it("reports the problems of a module that does not compile, as before", async () => {
    const built = await buildIsolated(`${HEAD}const n: number = "text";\n${RUN}`, TYPES);
    expect(built.module).toBeNull();
    expect(built.problems.join("\n")).toMatch(/workflow\.ts:2 TS2322/);
  });

  it("reports a module whose types exhaust the checker as one that does not compile, and goes on working", async () => {
    // 1 kB: each alias expands to 65,536 nested tuples. Checked in the server's own process, forty of them took
    // the whole heap, and Node aborts a process that runs out of heap.
    const bomb = `type T<N extends unknown[], K> = N extends [unknown, ...infer R] ? T<R, [K, 0]> | T<R, [K, 1]> : K;\ntype D = [${Array(16).fill(0).join(",")}];\n${Array.from({ length: 40 }, (_, i) => `type A${i} = T<D, ${i}>;`).join("\n")}\n`;
    const built = await buildIsolated(HEAD + bomb + RUN, TYPES, { ...CHECK_LIMITS, memoryMb: 128 });
    expect(built.module).toBeNull();
    expect(built.problems.join("\n")).toMatch(/could not be type-checked: it needed more than 128 MB/);
    expect((await buildIsolated(HEAD + RUN, TYPES)).problems).toEqual([]);
  });

  it("gives up on a check that takes too long", async () => {
    const bomb = `type T<N extends unknown[], K> = N extends [unknown, ...infer R] ? T<R, [K, 0]> | T<R, [K, 1]> : K;\ntype D = [${Array(16).fill(0).join(",")}];\n${Array.from({ length: 40 }, (_, i) => `type A${i} = T<D, ${i}>;`).join("\n")}\n`;
    const started = performance.now();
    const built = await buildIsolated(HEAD + bomb + RUN, TYPES, { ...CHECK_LIMITS, wallMs: 300 });
    expect(built.problems.join("\n")).toMatch(/could not be type-checked: it took longer than 300 ms/);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("refuses a module too large to be a workflow before it is parsed", async () => {
    const built = await buildIsolated(`${HEAD}${RUN}// ${"x".repeat(2000)}`, TYPES, { ...CHECK_LIMITS, sourceBytes: 1024 });
    expect(built).toEqual({ module: null, problems: ["workflow.ts is larger than 1024 bytes; a workflow is one small file"] });
  });
});
