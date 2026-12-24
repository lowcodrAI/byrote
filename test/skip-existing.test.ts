import { afterEach, describe, expect, it } from "vitest";
import { Worker, type WorkerEvent } from "../src/triggers/worker.js";
import type { Trigger } from "../src/types.js";
import { activate, DATABASES, open, SOURCE, until, type Bench } from "./helpers.js";

const WITH_ITEM = SOURCE.replace("properties: {}", 'properties: { item: { type: "object" } }');
const POLL: Trigger = { type: "poll", tool: "shop.list", everySeconds: 0.1, itemsPath: "items", idPath: "id", skipExisting: true };

describe.each(DATABASES)("a poll that skips what is already listed, on %s", (database) => {
  let bench: Bench;
  let trigger: Trigger;
  const workers: Worker[] = [];
  const polling: Promise<void>[] = [];
  const events: WorkerEvent[] = [];
  afterEach(async () => {
    await down();
    events.length = 0;
    await bench.project.close();
  });

  const up = async () => {
    const { store, config } = bench.project;
    const worker = new Worker({ store, config, runtime: await bench.project.runtime(), transport: await bench.project.tools(), triggerFor: async () => trigger, onEvent: (event) => events.push(event) });
    workers.push(worker);
    const poll = worker["poll"].bind(worker);
    worker["poll"] = (...args) => {
      const pass = poll(...args);
      polling.push(pass);
      return pass;
    };
    await worker.start();
  };
  /** A poll under way outlives stop(). It must not mark half of the list after a month has passed. */
  const down = async () => {
    for (const worker of workers.splice(0)) await worker.stop();
    await Promise.allSettled(polling.splice(0));
  };
  const list = (id: string) => { bench.world.items = [...bench.world.items, { id, cents: 5 }]; };
  const polls = () => bench.world.sent.filter((call) => call.tool === "shop.list").length;
  /** Two more polls than now: whatever the first of them started is there by the second. */
  const polledTwice = async () => { const before = polls(); await until(async () => polls() >= before + 2, "two polls"); };
  const ran = async () => (await bench.project.store.listRuns({})).map((run) => (run.input as { item: { id: string } }).item.id).sort();
  const begin = async (first: Trigger = POLL) => {
    bench = await open({ database });
    trigger = first;
    await activate(bench, WITH_ITEM);
  };

  it("starts with the next one, and never comes back to the others", async () => {
    await begin();
    await Promise.all([up(), up()]);
    await polledTwice();
    expect(await ran()).toEqual([]);
    expect(events).toEqual([{ type: "skipped", workflow: bench.trace.name, message: "2 already listed" }]);
    list("c");
    await until(async () => (await ran()).length > 0, "the new one");
    await down();
    // Listed while no worker was running: it came after the trigger was set, so it counts.
    list("d");
    // Another interval is the same poll.
    trigger = { ...POLL, everySeconds: 0.2 } as Trigger;
    await up();
    await until(async () => (await ran()).length > 1, "the one that came in between");
    await polledTwice();
    expect(await ran()).toEqual(["c", "d"]);
  });

  it("does not come back to them after a month away either", async () => {
    await begin();
    await up();
    await polledTwice();
    await down();
    await bench.project.store.db.exec(`UPDATE br_trigger_seen SET seen_at = seen_at - $2 WHERE tenant_id = $1`, [bench.project.config.tenant, 40 * 86_400_000]);
    await (await bench.project.runtime()).prune(bench.project.config.retentionDays);
    await up();
    await polledTwice();
    expect(await ran()).toEqual([]);
  });

  it("skips again when it is set again after a pause", async () => {
    await begin();
    await up();
    await polledTwice();
    await down();
    trigger = { type: "manual" };
    await up();
    await down();
    list("c");
    trigger = POLL;
    await up();
    await polledTwice();
    expect(await ran()).toEqual([]);
  });

  it("skips nothing when the poll was already there without it", async () => {
    await begin({ ...POLL, skipExisting: false } as Trigger);
    await up();
    await until(async () => (await ran()).length === 2, "what was listed");
    await down();
    list("c");
    trigger = POLL;
    await up();
    await until(async () => (await ran()).length > 2, "the new one");
    expect(await ran()).toEqual(["a", "b", "c"]);
  });
});
