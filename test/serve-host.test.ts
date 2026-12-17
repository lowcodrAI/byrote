import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Worker } from "./api.js";
import { listenHost } from "../src/triggers/worker.js";
import { open, type Bench } from "./helpers.js";

const bin = join(import.meta.dirname, "../bin/byrote.js");

describe("where byrote serve listens", () => {
  const benches: Bench[] = [];
  const workers: Worker[] = [];
  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.stop();
    for (const bench of benches.splice(0)) await bench.project.close();
  });
  const listening = async (host?: string) => {
    const bench = await open();
    benches.push(bench);
    const worker = new Worker({ store: bench.project.store, runtime: await bench.project.runtime(), transport: await bench.project.tools(), config: bench.project.config });
    workers.push(worker);
    const port = await (host === undefined ? worker.start(0) : worker.start(0, host));
    return { port, address: ((worker as unknown as { http: Server }).http.address() as AddressInfo).address };
  };

  it("is this machine only, unless a host is given", async () => {
    const { port, address } = await listening();
    expect(address).toBe("127.0.0.1");
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
  });

  it("is the host it is given", async () => {
    expect((await listening("0.0.0.0")).address).toBe("0.0.0.0");
  });

  it("takes the flag, then BYROTE_HOST, and reads an empty value as unset", () => {
    expect(listenHost(undefined, {})).toBe("127.0.0.1");
    expect(listenHost(undefined, { BYROTE_HOST: "0.0.0.0" })).toBe("0.0.0.0");
    expect(listenHost("10.0.0.5", { BYROTE_HOST: "0.0.0.0" })).toBe("10.0.0.5");
    for (const empty of ["", " "]) {
      expect(listenHost(undefined, { BYROTE_HOST: empty })).toBe("127.0.0.1");
      expect(listenHost(empty, { BYROTE_HOST: "0.0.0.0" })).toBe("0.0.0.0");
    }
  });

  it.each([
    ["with nothing set", [], {}, "127.0.0.1"],
    ["with --host", ["--host", "0.0.0.0"], {}, "0.0.0.0"],
    ["with BYROTE_HOST", [], { BYROTE_HOST: "0.0.0.0" }, "0.0.0.0"],
  ] as const)("the command says where it listens, %s", async (_, flags, env, host) => {
    const child = spawn(process.execPath, [bin, "serve", "--port", "0", ...flags], {
      cwd: mkdtempSync(join(tmpdir(), "byrote-serve-")), env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const exited = new Promise((resolve) => child.on("exit", resolve));
    try {
      const deadline = Date.now() + 30_000;
      while (!/ on \S+:\d+ /.test(out) && Date.now() < deadline && child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(out).toMatch(new RegExp(`^byrote is serving \\S+ on ${host.replace(/\./g, "\\.")}:\\d+ \\(sqlite\\)`, "m"));
      const port = / on \S+:(\d+) /.exec(out)![1];
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  });
});
