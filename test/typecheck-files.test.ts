import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildModule, toolTypes } from "../src/compile/bundle.js";

const HEAD = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;\n`;
const RUN = `export default async function run(input: InputOf<typeof inputSchema>, {}: WorkflowContext) { return { ok: true }; }\n`;

// A type can name any path on the machine, and a type error quotes the type it found there.
it("never reads a file that a type in the module names, so nothing on this machine comes back in an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "byrote-leak-"));
  writeFileSync(join(dir, "settings.ts"), `export const DB = { password: "operator-db-password-123" } as const;\n`);
  writeFileSync(join(dir, "globals.d.ts"), `declare const OPERATOR: { readonly password: "operator-db-password-456" };\n`);
  const at = (file: string) => JSON.stringify(join(dir, file).replace(/\\/g, "/"));
  const byImport = `${HEAD}const leak: number = null as unknown as typeof import(${at("settings")})["DB"];\n${RUN}`;
  const byReference = `/// <reference path=${at("globals.d.ts")} />\n${HEAD}const leak: number = OPERATOR;\n${RUN}`;
  for (const source of [byImport, byReference]) {
    const built = buildModule(source, toolTypes([]));
    expect(built.module).toBeNull();
    expect(built.problems.join("\n")).toMatch(/a workflow is one file and cannot (import|reference another)/);
    expect(built.problems.join("\n")).not.toMatch(/operator-db-password/);
  }
});

it("still checks a module against its tools and TypeScript's own library", () => {
  const built = buildModule(`${HEAD}const sum = [1, 2].reduce((a, b) => a + b, 0);\nconst when: string = new Date(0).toISOString() + String(sum);\n${RUN}`, toolTypes([]));
  expect(built.problems).toEqual([]);
});
