import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startPlatformServer } from "../src/platform/start.js";
import { standardTrace, World } from "./helpers.js";

const KEY = "0123456789abcdef0123";
const root = () => mkdtempSync(join(tmpdir(), "byrote-start-"));

describe("byrote server at start", () => {
  it("listens on this machine only unless told otherwise", async () => {
    const lines: string[] = [];
    const started = await startPlatformServer({ env: { BYROTE_API_KEY: KEY }, port: 0, root: root(), log: (line) => lines.push(line) });
    try {
      expect(started.host).toBe("127.0.0.1");
      expect(lines[0]).toMatch(/^byrote server on 127\.0\.0\.1:\d+ /);
    } finally {
      await started.close();
    }
    for (const empty of ["", " "]) {
      const blank = await startPlatformServer({ env: { BYROTE_API_KEY: KEY, BYROTE_HOST: empty }, port: 0, root: root() });
      expect(blank.host).toBe("127.0.0.1");
      await blank.close();
    }
    const wide = await startPlatformServer({ env: { BYROTE_API_KEY: KEY, BYROTE_HOST: "0.0.0.0" }, port: 0, root: root() });
    expect(wide.host).toBe("0.0.0.0");
    await wide.close();
  });

  it.each([
    ["BYROTE_RUNS_PER_TENANT", "four"], ["BYROTE_RUNS_TOTAL", "0"], ["BYROTE_JOBS_PER_TENANT", "2.5"],
    ["BYROTE_JOBS_TOTAL", "0"], ["BYROTE_JOBS_WAITING", "many"], ["BYROTE_MAX_BODY_BYTES", "1MB"],
    ["BYROTE_MAX_OUTPUT_BYTES", "-1"], ["BYROTE_SEND_LEASE_MS", "1e3"], ["BYROTE_MAX_RECORDINGS", "all"], ["BYROTE_MAX_RECORDINGS_BYTES", "0"],
  ])("refuses to start when %s is %j, rather than turn the limit off", async (name, value) => {
    await expect(startPlatformServer({ env: { BYROTE_API_KEY: KEY, [name]: value }, port: 0, root: root() })).rejects.toMatchObject({
      code: "CONFIG", message: expect.stringContaining(name),
    });
  });

  it.each([["BYROTE_MAX_RECORDINGS", "1", "one compile reads at most 1"], ["BYROTE_MAX_RECORDINGS_BYTES", "10", "the limit is 10"]])("holds a compile to %s", async (name, value, says) => {
    const server = await startPlatformServer({ env: { BYROTE_API_KEY: KEY, [name]: value }, port: 0, root: root() });
    try {
      const { store } = await server.platform.tenant("acme");
      for (const id of ["trc_a", "trc_b"]) await store.saveTrace({ ...standardTrace(new World()), id });
      const answer = await fetch(`http://127.0.0.1:${server.port}/v1/tenants/acme/workflows/sync/compile`, {
        method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ trace_ids: ["trc_a", "trc_b"] }),
      });
      expect(answer.status).toBe(413);
      expect(await answer.json()).toMatchObject({ code: "TOO_LARGE", detail: expect.stringContaining(says) });
    } finally {
      await server.close();
    }
  });

  it("refuses a port that is not a number", async () => {
    await expect(startPlatformServer({ env: { BYROTE_API_KEY: KEY }, port: Number("http"), root: root() })).rejects.toMatchObject({ code: "CONFIG" });
  });
});

it("ends quietly when the reader closes the pipe early, as in byrote --help | head", async () => {
  const child = spawn(process.execPath, [join(__dirname, "..", "bin", "byrote.js"), "--help"], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  // Read nothing and close at once: every write the CLI makes then meets a closed pipe.
  child.stdout.destroy();
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  expect(stderr).not.toMatch(/EPIPE|Unhandled/);
  expect(code).toBe(0);
});
