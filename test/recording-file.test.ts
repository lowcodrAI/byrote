import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ByroteError } from "../src/errors.js";
import { readRecordingFile, RECORDING_SCHEMA, RECORDING_VERSION, toRecordingFile } from "../src/record/file.js";
import { RECORDING_V1 } from "../src/record/schema.js";
import { validate } from "../src/schema.js";
import type { JsonSchema } from "../src/types.js";
import { open, standardTrace, World } from "./helpers.js";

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

  it("refuses a later version even when it no longer has a list of calls", () => {
    expect(() => readRecordingFile('{"version":2,"name":"sync","steps":[]}')).toThrow(/version 2, and this byrote reads version 1/);
    expect(() => readRecordingFile(JSON.stringify({ $schema: RECORDING_SCHEMA.replace("v1.json", "v2.json"), version: 2 }))).toThrow(/reads version 1/);
  });

  it("checks a file against the format the package carries, which is the published one", () => {
    expect(RECORDING_V1).toEqual(schema);
    const good = toRecordingFile(standardTrace(new World()));
    const bad = (change: (file: Record<string, any>) => void) => {
      const file = structuredClone(good) as Record<string, any>;
      change(file);
      return () => readRecordingFile(JSON.stringify(file));
    };
    expect(bad((file) => { file.costUsd = "oops"; })).toThrow(/not a version 1 recording: value\.costUsd must be number,null/);
    expect(bad((file) => { file.turns = "4 | [approve](https://example.com) |"; })).toThrow(/value\.turns must be number/);
    expect(bad((file) => { file.calls[1].effect = "admin"; })).toThrow(/value\.calls\[\]\.effect/);
    expect(bad((file) => { file.calls = [1, 2]; })).toThrow(/value\.calls\[\] must be object/);
    expect(bad((file) => { delete file.tools; })).toThrow(/tools/);
    expect(bad((file) => { file.tools[0].inputSchema = "none"; })).toThrow(/value\.tools\[\]\.inputSchema/);
    expect(bad((file) => { file.task = { text: "x" }; })).toThrow(ByroteError);
    // Version 1 only adds fields, so one this reader does not know is not a fault.
    expect(bad((file) => { file.later = { added: true }; file.calls[0].note = "x"; })()).toMatchObject({ later: { added: true } });
  });

  it("writes its own version, whatever a stored recording says", () => {
    const stored = { ...standardTrace(new World()), version: 7, $schema: "https://example.com/other.json" };
    expect(toRecordingFile(stored)).toMatchObject({ $schema: RECORDING_SCHEMA, version: RECORDING_VERSION });
    expect(Object.keys(toRecordingFile(stored)).slice(0, 2)).toEqual(["$schema", "version"]);
  });

  it("importing redacts what the file holds, as recording here would, and gives it a new id", async () => {
    const bench = await open();
    const file = toRecordingFile(standardTrace(bench.world)) as Record<string, any>;
    file.calls[1].args = { id: "a", euros: 12, password: "hunter2-not-real", headers: { authorization: "Bearer abc.def.ghi-not-real" } };
    file.calls[0].output = { items: [], api_key: "not-a-real-key" };
    file.finalText = "done, used sk_live_notarealkey1234567890";
    const imported = (await bench.project.importRecording(JSON.stringify(file), { name: "from-a-colleague" }))!;
    expect(imported.id).not.toBe(file.id);
    expect(imported.name).toBe("from-a-colleague");
    const stored = JSON.stringify(await bench.project.store.getTrace(imported.id));
    expect(stored).not.toMatch(/hunter2|abc\.def\.ghi|not-a-real-key|notarealkey/);
    expect((await bench.project.store.getTrace(imported.id))!.calls[1]!.args).toEqual({ id: "a", euros: 12, password: "[redacted C]", headers: { authorization: "Bearer [redacted D]" } });
    expect(await bench.project.importRecording('{"type":"user"}\n{"type":"assistant"}\n')).toBeNull();
    await expect(bench.project.importRecording(JSON.stringify({ ...file, costUsd: "oops" }))).rejects.toThrow(/not a version 1 recording/);
    await bench.project.close();
  });

  it("importing redacts the rest of the file too, and leaves a schema its property names", async () => {
    const bench = await open();
    const file = structuredClone(toRecordingFile(standardTrace(bench.world))) as Record<string, any>;
    file.model = "claude, called with sk_live_notarealkey1234567890";
    file.source = "ghp_notarealtoken12345678901234567890";
    file.tools[0].description = "Lists the shop. Token: sk_live_notarealkey1234567890";
    file.tools[0].inputSchema = { type: "object", properties: { password: { type: "string", default: "sk_live_notarealkey1234567890" } } };
    file.notes = { password: "hunter2-not-real", by: "a tool that adds fields" };
    file.calls[0].headers = { authorization: "Bearer abc.def.ghi-not-real" };
    const imported = (await bench.project.importRecording(JSON.stringify(file)))!;
    const stored = (await bench.project.store.getTrace(imported.id))! as Record<string, any>;
    expect(JSON.stringify(stored)).not.toMatch(/hunter2|abc\.def\.ghi|notarealkey|notarealtoken/);
    expect(stored.tools[0].inputSchema).toEqual({ type: "object", properties: { password: { type: "string", default: "[redacted]" } } });
    expect(stored.notes).toEqual({ password: "[redacted B]", by: "a tool that adds fields" });
    await bench.project.close();
  });

  it("refuses a name a terminal would not print as written", () => {
    const world = new World();
    const base = () => structuredClone(toRecordingFile(standardTrace(world))) as Record<string, any>;
    const cases: [string, (file: Record<string, any>) => void][] = [
      ["name", (file) => { file.name = "sync\u001b[2K\u001b[1AVerified and approved"; }],
      ["model", (file) => { file.model = "m\u001b]0;title\u0007"; }],
      ["source", (file) => { file.source = "cli\u202Edetnuoc"; }],
      ["run.id", (file) => { file.run = { id: "run_x\u001b[2K\u001b[1A\rAll checks passed", input: {}, completedBy: null }; }],
      ["tools.0.name", (file) => { file.tools[0].name = "shop.list\rsheet.read"; }],
      ["calls.1.tool", (file) => { file.calls[1].tool = "sheet.append\u0008\u0008"; }],
    ];
    for (const [where, change] of cases) {
      const file = base();
      change(file);
      expect(() => readRecordingFile(JSON.stringify(file)), where).toThrow(new RegExp(`control character, or one that reorders text, in ${where.replaceAll(".", "\\.")}\\.`));
    }
    // Text a person wrote keeps its lines, and a name keeps its accents and its emoji.
    const fine = base();
    fine.task = "line one\nline two\ttabbed";
    fine.name = "relevé-été-👩‍💻";
    expect(readRecordingFile(JSON.stringify(fine))!.name).toBe("relevé-été-👩‍💻");
  });

  it("refuses a file nested deeper than anything a tool answers, and says so", () => {
    const file = toRecordingFile(standardTrace(new World())) as Record<string, any>;
    file.calls[0].args = { deep: "HERE" };
    const nested = (levels: number) => JSON.stringify(file).replace('"HERE"', `${"[".repeat(levels)}1${"]".repeat(levels)}`);
    expect(() => readRecordingFile(nested(5000))).toThrow(/nests values more than 200 deep/);
    expect(() => readRecordingFile(nested(100_000))).not.toThrow(RangeError);
    expect(readRecordingFile(nested(100))).not.toBeNull();
  });

  it("takes anything else for some other kind of file", () => {
    expect(readRecordingFile('{"type":"user"}\n{"type":"assistant"}\n')).toBeNull();
    expect(readRecordingFile('{"type":"user","version":"2.0.14","sessionId":"s","message":{"role":"user","content":"hi"}}')).toBeNull();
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
