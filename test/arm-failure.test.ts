import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../src/store.js";
import { Worker, type WorkerEvent } from "../src/triggers/worker.js";
import { activate, open, SOURCE, until } from "./helpers.js";
import { onboard, rig, unique } from "./platform-rig.js";

const EVERY_SECOND = { type: "cron", schedule: "* * * * * *" } as const;

afterEach(() => vi.restoreAllMocks());

it("a database error while one workflow is armed leaves the others armed, and that one is tried again", async () => {
  const bench = await open();
  const events: WorkerEvent[] = [];
  for (const workflow of ["a-first", "b-second"]) await activate(bench, SOURCE, { trigger: EVERY_SECOND, workflow });
  const worker = new Worker({ store: bench.project.store, runtime: await bench.project.runtime(), transport: await bench.project.tools(), config: bench.project.config, onEvent: (event) => events.push(event) });
  const ran = (workflow: string) => async () => (await bench.project.store.listRuns({ workflow })).length > 0;
  try {
    vi.spyOn(Store.prototype, "watch").mockRejectedValueOnce(new Error("the connection was lost"));
    await worker.start();
    expect(events).toContainEqual({ type: "error", workflow: "a-first", message: "the trigger could not be armed, and will be tried again: the connection was lost" });
    await until(ran("b-second"), "the workflow after it");
    expect(await ran("a-first")()).toBe(false);
    await worker.refresh();
    await until(ran("a-first"), "the one that failed");
  } finally {
    await worker.stop();
    await bench.project.close();
  }
});

it("a database error in retention leaves the worker started", async () => {
  const bench = await open();
  const events: WorkerEvent[] = [];
  await activate(bench, SOURCE, { trigger: EVERY_SECOND });
  const worker = new Worker({ store: bench.project.store, runtime: await bench.project.runtime(), transport: await bench.project.tools(), config: bench.project.config, onEvent: (event) => events.push(event) });
  try {
    vi.spyOn(Store.prototype, "prune").mockRejectedValue(new Error("the connection was lost"));
    await worker.start();
    expect(events).toContainEqual({ type: "error", message: "retention could not run: the connection was lost" });
    await until(async () => (await bench.project.store.listRuns({})).length > 0, "a run of the schedule");
  } finally {
    await worker.stop();
    await bench.project.close();
  }
});

it("a tenant whose worker failed to start is started again", async () => {
  const r = await rig("sqlite");
  const tenant = `acme-${unique()}`;
  await onboard(r, tenant);
  const list = vi.spyOn(Store.prototype, "listWorkflows").mockRejectedValueOnce(new Error("the connection was lost"));
  expect((await r.api("PUT", `/v1/tenants/${tenant}/workflows/contacts-to-sheet/trigger`, EVERY_SECOND)).status).toBe(500);
  expect(list).toHaveBeenCalled();
  await r.platform.startWorkers();
  const { store } = await r.platform.tenant(tenant);
  await until(async () => (await store.listRuns({})).length > 0, "a run of the schedule");
});
