import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/store.js";
import { Worker } from "../src/triggers/worker.js";
import type { Trigger } from "../src/types.js";
import { activate, DATABASES, open, SOURCE, until, type Bench } from "./helpers.js";

const WITH_ITEM = SOURCE.replace("properties: {}", 'properties: { item: { type: "object" } }');
const POLL: Trigger = { type: "poll", tool: "shop.list", everySeconds: 0.1, itemsPath: "items", idPath: "id" };
const DAY = 86_400_000;

describe.each(DATABASES)("what a poll has seen, on %s", (database) => {
  let bench: Bench;
  let worker: Worker | null = null;
  let polling: Promise<void> = Promise.resolve();
  afterEach(async () => {
    vi.restoreAllMocks();
    await down();
    await bench.project.close();
  });

  const up = async () => {
    const { store, config } = bench.project;
    worker = new Worker({ store, config, runtime: await bench.project.runtime(), transport: await bench.project.tools() });
    const poll = worker["poll"].bind(worker);
    worker["poll"] = (...args) => (polling = poll(...args));
    await worker.start();
    // By the second poll, whatever the first one started is there.
    const before = polls();
    await until(async () => polls() >= before + 2, "two polls");
  };
  /** A poll under way outlives stop(). It must not mark half of the list after a month has passed. */
  const down = async () => { await worker?.stop(); worker = null; await polling.catch(() => undefined); };
  const polls = () => bench.world.sent.filter((call) => call.tool === "shop.list").length;
  const runs = async () => (await bench.project.store.listRuns({})).map((run) => (run.input as { item: { id: string } }).item.id).sort();
  const seen = async () => (await bench.project.store.db.query(`SELECT item_key FROM br_trigger_seen WHERE tenant_id = $1 AND item_key LIKE 'poll:%'`, [bench.project.config.tenant])).length;
  const sql = (statement: string, ...params: (string | number)[]) => bench.project.store.db.exec(statement, [bench.project.config.tenant, ...params]);
  /** As if all of it had happened this much earlier: nobody polled since. */
  const daysAway = async (days: number) => {
    await sql(`UPDATE br_trigger_seen SET seen_at = seen_at - $2 WHERE tenant_id = $1`, days * DAY);
    await sql(`UPDATE br_runs SET ended_at = ended_at - $2 WHERE tenant_id = $1`, days * DAY);
  };
  /** The same, with a poll every day: the last one is not long ago. */
  const daysPolled = async (days: number) => {
    await daysAway(days);
    await sql(`UPDATE br_trigger_seen SET seen_at = seen_at + $2 WHERE tenant_id = $1 AND item_key = 'polled'`, days * DAY);
  };
  /** One start and stop, with these items listed. */
  const listing = async (...items: Bench["world"]["items"]) => {
    bench.world.items = items;
    await up();
    await down();
  };
  const begin = async (retentionDays = 30) => {
    bench = await open({ database, config: { retentionDays } });
    await activate(bench, WITH_ITEM, { trigger: POLL });
    await up();
    await until(async () => (await bench.project.store.listRuns({ status: "completed" })).length === 2, "the first two");
    await down();
  };

  it.each([1, 30])("is not run again after a month away, though the runs themselves are gone: retention of %i days", async (retentionDays) => {
    await begin(retentionDays);
    const [a, b] = bench.world.items;
    await daysAway(40);
    // Also what happens between two polls that are further apart than retention.
    await (await bench.project.runtime()).prune(bench.project.config.retentionDays);
    expect(await runs()).toEqual([]);
    // An answer with nothing in it, or not all of it, is no reason to forget either.
    await listing();
    await listing(a!);
    await listing(a!, b!);
    expect(await runs()).toEqual([]);
  });

  it("is not run again when the first poll after a month away is cut short", async () => {
    await begin();
    await daysAway(40);
    await (await bench.project.runtime()).prune(bench.project.config.retentionDays);
    const { store, config } = bench.project;
    const { markSeen } = Store.prototype;
    const marked = vi.spyOn(Store.prototype, "markSeen").mockRejectedValue(new Error("the connection was lost")).mockImplementationOnce(markSeen);
    worker = new Worker({ store, config, runtime: await bench.project.runtime(), transport: await bench.project.tools() });
    await worker.start();
    await until(async () => marked.mock.calls.length >= 2, "the second item");
    await worker.stop();
    marked.mockRestore();
    await listing(...bench.world.items);
    expect(await runs()).toEqual([]);
  });

  it("is not run again after an upgrade from a version that kept no time of a poll", async () => {
    await begin(1);
    const [a, b] = bench.world.items;
    await sql(`DELETE FROM br_trigger_seen WHERE tenant_id = $1 AND item_key = 'polled'`);
    // A long list is not marked in one go.
    await sql(`UPDATE br_trigger_seen SET seen_at = seen_at - 60000 WHERE tenant_id = $1 AND item_key = (SELECT MIN(item_key) FROM br_trigger_seen WHERE tenant_id = $1 AND item_key LIKE 'poll:%')`);
    await daysAway(40);
    await (await bench.project.runtime()).prune(bench.project.config.retentionDays);
    await listing();
    await listing(a!, b!);
    expect(await runs()).toEqual([]);
  });

  it("is forgotten once it has been off the list for as long as runs are kept", async () => {
    await begin();
    const [a, b] = bench.world.items;
    await listing(a!);
    await daysPolled(28);
    await listing(a!);
    expect(await seen(), "28 days are not enough").toBe(2);
    await daysAway(40);
    await listing(a!);
    expect(await seen(), "days without a poll do not count").toBe(2);
    await daysPolled(2);
    await listing(a!);
    expect(await seen()).toBe(1);
    bench.world.items = [a!, b!];
    await up();
    // The runs of the first time are gone by now: this one is new.
    await until(async () => (await runs()).length > 0, "the one that came back");
    expect(await runs()).toEqual(["b"]);
  });

  it("has the days away taken out once, by whichever worker is first", async () => {
    await begin();
    await daysAway(40);
    const { store } = bench.project;
    const began = Date.now();
    await Promise.all(Array.from({ length: 8 }, () => store.forgetUnlisted(bench.trace.name, began, 30 * DAY)));
    const [row] = await store.db.query(`SELECT MIN(seen_at) AS first, MAX(seen_at) AS last FROM br_trigger_seen WHERE tenant_id = $1 AND item_key LIKE 'poll:%'`, [bench.project.config.tenant]);
    expect(await seen()).toBe(2);
    expect(Number(row!.first)).toBeGreaterThan(began - 1.1 * DAY);
    expect(Number(row!.last)).toBeLessThan(began);
  });

  it("does not hold up the polls when it cannot be forgotten", async () => {
    await begin();
    const forget = vi.spyOn(Store.prototype, "forgetUnlisted").mockRejectedValue(new Error("the connection was lost"));
    bench.world.items = [...bench.world.items, { id: "c", cents: 100 }];
    await up();
    await until(async () => (await runs()).includes("c"), "the new one");
    expect(forget).toHaveBeenCalled();
  });
});
