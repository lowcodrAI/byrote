import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXIT, finish } from "../src/cli/main.js";
import { activate, open, runOnce, type Bench } from "./helpers.js";

const bin = join(import.meta.dirname, "../bin/byrote.js");
const byrote = (cwd: string, ...args: string[]) => {
  const { BYROTE_DATABASE_URL: _url, BYROTE_API_KEY: _key, ...env } = process.env;
  return spawnSync(process.execPath, [bin, ...args], { cwd, env: { ...env, NO_COLOR: "1" }, encoding: "utf8" });
};

describe("exit codes", () => {
  let bench: Bench | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await bench?.project.close();
    bench = undefined;
  });
  const quiet = () => vi.spyOn(process.stdout, "write").mockImplementation(() => true);

  it("2 for a command that could not start: unknown, badly called, or badly set up", () => {
    const cwd = mkdtempSync(join(tmpdir(), "byrote-exit-"));
    expect(byrote(cwd, "nope").status).toBe(2);
    const flag = byrote(cwd, "run", "--bogus");
    expect(flag.status).toBe(2);
    expect(flag.stderr).toContain("usage: byrote run");
    expect(byrote(cwd, "init").status).toBe(0);
    const again = byrote(cwd, "init");
    expect(again.status).toBe(2);
    expect(again.stderr).toContain("already exists");
    expect(byrote(cwd, "server").status).toBe(2);
  });

  it("1 for a command that started and could not do what was asked", () => {
    const cwd = mkdtempSync(join(tmpdir(), "byrote-exit-"));
    expect(byrote(cwd, "init").status).toBe(0);
    const missing = byrote(cwd, "timeline", "run_nope");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("NOT_FOUND");
  });

  it("0 for a run that completed", async () => {
    bench = await open();
    await activate(bench);
    const run = await runOnce(bench);
    quiet();
    expect(await finish(bench.project, run.id, true)).toBe(EXIT.ok);
  });

  it("3 for a run that waits for a person, which is not a failure and must not be started again", async () => {
    bench = await open({ config: { policy: { rules: [{ tool: "*", effect: "allow" }, { tool: "sheet.append", effect: "ask" }] } } });
    await activate(bench);
    const run = await runOnce(bench);
    expect(run.status).toBe("waiting");
    quiet();
    expect(await finish(bench.project, run.id, true)).toBe(3);
    expect(bench.world.writes).toHaveLength(0);
  });

  it("1 for a run that failed", async () => {
    bench = await open();
    await activate(bench);
    bench.world.items = [{ id: "a" }] as typeof bench.world.items;
    const run = await runOnce(bench);
    expect(run.status).toBe("failed");
    quiet();
    expect(await finish(bench.project, run.id, true)).toBe(EXIT.failed);
  });
});
