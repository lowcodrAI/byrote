import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error: the suite is plain JavaScript, so any platform can run it without a build.
import { checkPlatform, checkServer } from "../protocol/conformance/conformance.mjs";
import { DATABASES } from "./helpers.js";
import { KEY, rig, SECRET } from "./platform-rig.js";
import { SimPlatform } from "./sim-platform.js";

type Result = { name: string; ok: boolean; reason?: string };
const failures = (results: Result[]) => results.filter((result) => !result.ok);

let sims: SimPlatform[] = [];
afterEach(async () => {
  for (const sim of sims) await sim.close();
  sims = [];
});

describe("the conformance suite", () => {
  it("passes the simulated platform, with two secrets in rotation", async () => {
    const sim = new SimPlatform(["old-secret-0123456789", "new-secret-0123456789"]);
    sims.push(sim);
    const results: Result[] = await checkPlatform({ url: await sim.listen(), secrets: sim.secrets });
    expect(failures(results)).toEqual([]);
    expect(results.length).toBeGreaterThanOrEqual(10);
  });

  it("fails a platform that skips the signature check", async () => {
    const sim = new SimPlatform(["a-secret-0123456789"]);
    sims.push(sim);
    const url = await sim.listen();
    sim.handle = ((original) => (raw: string, headers: Record<string, string | undefined>) =>
      original(raw, { ...headers, "byrote-signature": undefined }).then((reply) => (reply.status === 401 ? { status: 200, body: { tools: [] } } : reply)))(sim.handle.bind(sim));
    const results: Result[] = await checkPlatform({ url, secrets: sim.secrets });
    expect(failures(results).map((result) => result.name)).toEqual(expect.arrayContaining(["a wrong signature is refused", "a timestamp more than five minutes off is refused"]));
  });
});

describe.each(DATABASES)("the conformance suite against byrote server, on %s", (database) => {
  it("passes", async () => {
    const r = await rig(database);
    const base = `http://127.0.0.1:${(r.server.address() as { port: number }).port}`;
    const results: Result[] = await checkServer({ url: base, key: KEY, platform: (await r.platform.callback())!.url, secrets: [SECRET] });
    expect(failures(results)).toEqual([]);
  });
});
