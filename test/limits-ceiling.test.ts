import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startPlatformServer } from "../src/platform/start.js";
import { activate, open, runOnce } from "./helpers.js";
import { KEY, rig, unique } from "./platform-rig.js";

// The sandbox limits are the operator's. A tenant may ask for less.

it("refuses a tenant that asks for more than the operator's limits, and takes less", async () => {
  const r = await rig("sqlite");
  const tenant = `acme-${unique()}`;
  for (const [limits, message] of [
    [{ memoryMb: 1_000_000 }, /limits\.memoryMb cannot be more than 128, the operator's limit/],
    [{ wallMs: 2_000_000_000 }, /limits\.wallMs cannot be more than 300000/],
    [{ maxToolCalls: 201 }, /limits\.maxToolCalls cannot be more than 200/],
  ] as const) {
    const answer = await r.api("PUT", `/v1/tenants/${tenant}/config`, { limits });
    expect(answer.status, JSON.stringify(limits)).toBe(422);
    expect(answer.body.detail).toMatch(message);
  }
  expect((await r.api("PUT", `/v1/tenants/${tenant}/config`, { limits: { memoryMb: 64, wallMs: 300_000 } })).status).toBe(200);
  expect((await r.platform.tenant(tenant)).config.limits).toEqual({ wallMs: 300_000, memoryMb: 64, maxToolCalls: 200 });
});

it("lowers limits that were stored before there was a ceiling", async () => {
  const root = mkdtempSync(join(tmpdir(), "byrote-limits-"));
  const env = { BYROTE_API_KEY: KEY };
  const first = await startPlatformServer({ env, port: 0, root });
  await (await first.platform.tenant("greedy")).store.putSettings({ limits: { memoryMb: 1_000_000, wallMs: 1_000 } });
  await first.close();
  const second = await startPlatformServer({ env, port: 0, root });
  try {
    expect((await second.platform.tenant("greedy")).config.limits).toEqual({ wallMs: 1_000, memoryMb: 128, maxToolCalls: 200 });
  } finally {
    await second.close();
  }
});

it("runs a version under today's limits, whatever limits it was compiled with", async () => {
  const bench = await open();
  await activate(bench);
  // The version's envelope says 200 calls, and keeps saying it. The config, since, says one.
  bench.project.config.limits.maxToolCalls = 1;
  expect(await runOnce(bench)).toMatchObject({ status: "failed", error: { code: "LIMIT_TOOL_CALLS" } });
  await bench.project.close();
});
