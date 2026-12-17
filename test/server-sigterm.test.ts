import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { KEY, SECRET, onboard, rig, unique } from "./platform-rig.js";

// A tool call can take a minute. SIGTERM must not wait for it: its intent is journaled, and the next start resumes it.
// Windows has no SIGTERM a process can catch: kill() ends it outright there.
it.skipIf(process.platform === "win32")("byrote server exits within seconds of SIGTERM while a tool call hangs", async () => {
  const r = await rig("sqlite");
  const t = `acme-${unique()}`;
  await onboard(r, t);
  const callbackUrl = (await r.platform.callback())!.url;
  // Hand the database to a real `byrote server` process: this one lets go of it first.
  await new Promise((done) => r.server.close(done));
  const close = r.platform.close.bind(r.platform);
  await close();
  (r.platform as unknown as { close: () => Promise<void> }).close = async () => undefined;

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  r.sim.intercept = async (call) => {
    if (call.tool === "sheet.append") await held;
    return undefined;
  };
  const child = spawn(process.execPath, [join(__dirname, "..", "bin", "byrote.js"), "server", "--port", "0"], {
    cwd: r.root,
    env: { PATH: process.env.PATH ?? "", BYROTE_API_KEY: KEY, BYROTE_DATABASE_URL: r.database, BYROTE_CALLBACK_URL: callbackUrl, BYROTE_CALLBACK_SECRETS: SECRET },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  try {
    const port = await r.until(async () => /on 127\.0\.0\.1:(\d+)/.exec(stdout)?.[1], (found) => Boolean(found), "the server to listen", 30_000);
    const started = await fetch(`http://127.0.0.1:${port}/v1/tenants/${t}/workflows/contacts-to-sheet/runs`, {
      method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: "{}",
    });
    expect(started.status, stderr).toBe(201);
    await r.until(async () => r.sim.calls.some((call) => call.tool === "sheet.append"), Boolean, "the write to hang", 30_000);
    const signalled = Date.now();
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), 10_000))]);
    expect(code).toBe(0);
    expect(Date.now() - signalled).toBeLessThan(6_000);
    expect(stderr).toMatch(/stopped with work in flight/);
  } finally {
    release();
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}, 90_000);
