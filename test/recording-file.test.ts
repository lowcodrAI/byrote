import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ByroteError } from "../src/errors.js";
import { readRecordingFile, RECORDING_SCHEMA, RECORDING_VERSION, toRecordingFile } from "../src/record/file.js";
import { validate } from "../src/schema.js";
import type { JsonSchema } from "../src/types.js";
import { standardTrace, World } from "./helpers.js";

const root = join(import.meta.dirname, "..");
const schema = JSON.parse(readFileSync(join(root, "protocol/recording/v1.json"), "utf8")) as JsonSchema & { $id: string };
const examples = readdirSync(join(root, "examples"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join("examples", entry.name, "trace.json"))
  .filter((file) => { try { readFileSync(join(root, file)); return true; } catch { return false; } });

describe("the recording file", () => {
  it("is written with its version and the address of its schema, and reads back as the same recording", () => {
    const trace = standardTrace(new World());
    const file = toRecordingFile(trace);
    expect(Object.keys(file).slice(0, 2)).toEqual(["$schema", "version"]);
    expect(file).toMatchObject({ $schema: RECORDING_SCHEMA, version: RECORDING_VERSION });
    expect(schema.$id).toBe(RECORDING_SCHEMA);
    expect(validate(schema, structuredClone(file))).toBeNull();
    expect(readRecordingFile(JSON.stringify(file))).toEqual(trace);
  });

  it("the schema refuses a file without a version, or without its calls", () => {
    const { version: _version, ...unversioned } = toRecordingFile(standardTrace(new World()));
    expect(validate(schema, unversioned)).toMatch(/version/);
    const { calls: _calls, ...empty } = toRecordingFile(standardTrace(new World()));
    expect(validate(schema, empty)).toMatch(/calls/);
  });

  it("reads a file from before files had a version as version 1", () => {
    const trace = standardTrace(new World());
    expect(readRecordingFile(JSON.stringify(trace))).toEqual(trace);
  });

  it.each([2, 0, "1", null])("refuses version %j, and says which one it reads", (version) => {
    const text = JSON.stringify({ ...toRecordingFile(standardTrace(new World())), version });
    expect(() => readRecordingFile(text)).toThrow(ByroteError);
    expect(() => readRecordingFile(text)).toThrow(/reads version 1/);
  });

  it("takes anything else for some other kind of file", () => {
    expect(readRecordingFile('{"type":"user"}\n{"type":"assistant"}\n')).toBeNull();
    expect(readRecordingFile("[]")).toBeNull();
    expect(readRecordingFile('{"name":"x"}')).toBeNull();
    expect(readRecordingFile('{"version":2}')).toBeNull();
  });

  it("every example in the repository is a version 1 file", () => {
    expect(examples.length).toBeGreaterThanOrEqual(4);
    for (const file of examples) {
      const value = JSON.parse(readFileSync(join(root, file), "utf8")) as { version?: number };
      expect(validate(schema, structuredClone(value)), file).toBeNull();
      expect(value.version, file).toBe(RECORDING_VERSION);
      expect(readRecordingFile(JSON.stringify(value)), file).not.toHaveProperty("version");
    }
  });
});
