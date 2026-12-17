import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Platform } from "../src/platform/platform.js";
import { Worker } from "../src/triggers/worker.js";
import { stubProvider } from "./helpers.js";

// A worker left running after close() keeps byrote server up after SIGTERM: its intervals hold the event loop,
// and each tick fails on the closed pool. These start workers the ways a live server does, then close.
async function platform(): Promise<Platform> {
  const root = mkdtempSync(join(tmpdir(), "byrote-shutdown-"));
  return Platform.open({ database: join(root, "platform.db"), root, callback: null, provider: stubProvider([]) });
}

function watchWorkers(): { started: Worker[]; live: () => Worker[] } {
  const started: Worker[] = [];
  const start = Worker.prototype.start;
  vi.spyOn(Worker.prototype, "start").mockImplementation(function (this: Worker, port?: number) {
    started.push(this);
    return start.call(this, port);
  });
  // A worker is live while it holds a timer or a schedule: what keeps a process from exiting.
  const live = () => started.filter((worker) => {
    const inside = worker as unknown as { timers: Set<unknown>; schedules: Map<string, unknown> };
    return inside.timers.size > 0 || inside.schedules.size > 0;
  });
  return { started, live };
}

afterEach(() => vi.restoreAllMocks());

describe("closing the platform", () => {
  it("starts one worker for a tenant that two callers start at once, and stops it", async () => {
    const workers = watchWorkers();
    const p = await platform();
    await Promise.all([p.refreshTriggers("acme"), p.refreshTriggers("acme")]);
    expect(workers.started).toHaveLength(1);
    await p.close();
    expect(workers.live()).toEqual([]);
  });

  it("stops a worker that was still starting when close() began", async () => {
    const workers = watchWorkers();
    const p = await platform();
    const starting = p.refreshTriggers("globex");
    await p.close();
    await starting.catch(() => undefined);
    expect(workers.live()).toEqual([]);
  });

  it("refuses to open a tenant once closed", async () => {
    const p = await platform();
    await p.close();
    await expect(p.tenant("initech")).rejects.toMatchObject({ code: "STATE" });
  });
});
